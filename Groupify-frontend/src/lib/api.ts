/**
 * API Client
 * Handles authenticated API requests to the backend
 */

import { API_BASE_URL } from './config';
import { ApiError, SPOTIFY_REAUTH_REQUIRED, SPOTIFY_REAUTH_EVENT } from './apiError';
import { User, SpotifyDevice, Group, Share, Invite, UserStats, GroupSettings, SpotifyTrack, ListenerReflexData, NotificationPreferences, UnheardShares } from '../types';
import { AnalyticsRange, BetweenYou, TasteGravityResponse, ViewerSummary, ViewerSummaryRange } from '../types/analytics';
import type { SongsRange, SongsResponse } from '../types/analytics';
import type { SongsSummary } from '../types/analytics';
import type { GoldenHour, GoldenHourRange } from '../types/analytics';
import { logger } from '../utils/logger';

const TOKEN_STORAGE_KEY = 'groupify_token';

/**
 * Get stored authentication token from localStorage
 */
export const getToken = (): string | null => {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
};

/**
 * Store authentication token in localStorage
 */
export const setToken = (token: string): void => {
  localStorage.setItem(TOKEN_STORAGE_KEY, token);
};

/**
 * Remove authentication token from localStorage
 */
export const removeToken = (): void => {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
};

/** Body of an error response from the backend. */
interface ErrorBody {
  message?: string;
  code?: string;
  /** Seconds to wait, sent with a 429 from the player API (#121). */
  retryAfter?: number;
}

/** The wait a 429 body asked for, in ms, or null if it gave none. */
const retryAfterMsOf = (body: ErrorBody): number | null =>
  typeof body.retryAfter === 'number' && body.retryAfter >= 0 ? body.retryAfter * 1000 : null;

/**
 * When the server says the user's Spotify sign-in has expired, tell the app
 * (UserContext signs the user out). Returns the code to put on the ApiError.
 */
const announceIfSpotifyReauth = (body: ErrorBody): string | null => {
  if (body.code === SPOTIFY_REAUTH_REQUIRED) {
    window.dispatchEvent(new CustomEvent(SPOTIFY_REAUTH_EVENT, { detail: { message: body.message } }));
  }
  return body.code ?? null;
};

// Track whether a token refresh is already in progress to avoid parallel refreshes
let refreshPromise: Promise<string | null> | null = null;

/** Statuses /auth/refresh-jwt uses to refuse a token. Anything else is a failure, not a verdict. */
const REFRESH_REFUSED_STATUSES = [400, 401, 403];

/**
 * Attempt to refresh an expired JWT token.
 *
 * Returns the new token, or null when the server refused the refresh, which
 * ends the session. If the refresh couldn't be completed (network error or a
 * server failure), it throws an ApiError instead. That says nothing about the
 * token, so callers mustn't treat it as a sign-out.
 */
const refreshJwtToken = async (): Promise<string | null> => {
  const expiredToken = getToken();
  if (!expiredToken) return null;

  // fetchOrNetworkError is defined further down. That's fine: this only runs
  // after the module has finished loading.
  const response = await fetchOrNetworkError(`${API_BASE_URL}/auth/refresh-jwt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: expiredToken }),
  });

  if (REFRESH_REFUSED_STATUSES.includes(response.status)) {
    const refusal: ErrorBody = await response.json().catch(() => ({}));
    if (announceIfSpotifyReauth(refusal) === SPOTIFY_REAUTH_REQUIRED) {
      // Surface the real reason, not the original "Token expired", so callers
      // can tell the user has already been told.
      throw new ApiError(refusal.message || 'Spotify sign-in required', {
        status: response.status,
        code: SPOTIFY_REAUTH_REQUIRED,
      });
    }
    return null;
  }

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: '' }));
    throw new ApiError(error.message || `Token refresh failed (status ${response.status})`, {
      status: response.status,
    });
  }

  // A 200 that isn't JSON (a proxy or captive portal page) is a failure, not a refusal.
  const data = await response.json().catch(() => {
    throw new ApiError('Token refresh returned an unexpected response', { status: response.status });
  });
  if (data.success && data.token) {
    setToken(data.token);
    return data.token;
  }
  return null;
};

/**
 * Call fetch, turning a failure to reach the server into an ApiError.
 * fetch() rejects with a TypeError for network failures in every browser,
 * but the message varies ("Failed to fetch" in Chrome, "Load failed" in
 * Safari, "NetworkError when attempting to fetch resource." in Firefox),
 * so classify by where it was thrown, not by its message. Aborts reject
 * with a DOMException and pass through unchanged.
 */
const fetchOrNetworkError = async (input: string, init: RequestInit): Promise<Response> => {
  try {
    return await fetch(input, init);
  } catch (error) {
    if (error instanceof TypeError) {
      throw new ApiError(
        'Network error: Unable to reach the server. Please check your connection.',
        { isNetworkError: true }
      );
    }
    throw error;
  }
};

/**
 * Make an authenticated API request
 */
export const fetchWithAuth = async (
  endpoint: string,
  options: RequestInit = {}
): Promise<Response> => {
  const token = getToken();

  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...options.headers,
  };

  if (token) {
    (headers as Record<string, string>)['Authorization'] = `Bearer ${token}`;
  }

  const url = endpoint.startsWith('http') ? endpoint : `${API_BASE_URL}${endpoint}`;

  const response = await fetchOrNetworkError(url, {
    ...options,
    headers,
  });

  // On 401 "Token expired", try to refresh and retry once
  if (response.status === 401) {
    const body: ErrorBody = await response.json().catch(() => ({ message: '' }));
    if (body.message === 'Token expired') {
      // Deduplicate concurrent refresh attempts
      if (!refreshPromise) {
        refreshPromise = refreshJwtToken().finally(() => { refreshPromise = null; });
      }
      const newToken = await refreshPromise;

      if (newToken) {
        // Retry the original request with the new token
        const retryHeaders: HeadersInit = {
          'Content-Type': 'application/json',
          ...options.headers,
          'Authorization': `Bearer ${newToken}`,
        };
        const retryResponse = await fetchOrNetworkError(url, { ...options, headers: retryHeaders });

        if (!retryResponse.ok) {
          const retryError: ErrorBody = await retryResponse.json().catch(() => ({ message: 'An error occurred' }));
          throw new ApiError(
            retryError.message || `HTTP error! status: ${retryResponse.status}`,
            { status: retryResponse.status, code: announceIfSpotifyReauth(retryError), retryAfterMs: retryAfterMsOf(retryError) }
          );
        }
        return retryResponse;
      }
    }

    // Refresh failed or non-expiry 401 — throw as normal
    const errorMessage = body.message || `HTTP error! status: ${response.status}`;
    throw new ApiError(errorMessage, { status: response.status, code: announceIfSpotifyReauth(body) });
  }

  if (!response.ok) {
    const error: ErrorBody = await response.json().catch(() => ({ message: 'An error occurred' }));
    const errorMessage = error.message || `HTTP error! status: ${response.status}`;
    throw new ApiError(errorMessage, { status: response.status, code: error.code ?? null, retryAfterMs: retryAfterMsOf(error) });
  }

  return response;
};

/**
 * Exchange a one-time auth code for a JWT token
 */
export const exchangeCode = async (code: string): Promise<string> => {
  const response = await fetch(`${API_BASE_URL}/auth/exchange-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });

  const data = await response.json();

  if (!response.ok || !data.success) {
    throw new Error(data.message || 'Failed to exchange auth code');
  }

  return data.token;
};

/**
 * Get the current authenticated user
 */
export const getCurrentUser = async (): Promise<User> => {
  const response = await fetchWithAuth('/auth/me');
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch user');
  }

  // Map backend user to frontend User type
  const user = data.user;
  return {
    _id: user._id,
    id: user._id,
    spotifyId: user.spotifyId,
    displayName: user.displayName,
    email: user.email,
    profileImage: user.profileImage,
    groups: user.groups || [],
    isActive: user.isActive,
    notificationPreferences: user.notificationPreferences,
  };
};

/**
 * Get Spotify access token for Web Playback SDK
 */
export const getSpotifyAccessToken = async (): Promise<string> => {
  const response = await fetchWithAuth('/auth/spotify-token');
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to get Spotify access token');
  }

  return data.accessToken;
};

/**
 * Get the Spotify OAuth login URL
 * @param appIndex - Optional app slot (0, 1, 2...) for multi-app workaround. Users 6-10 use app=1, users 11-15 use app=2.
 */
export const getLoginUrl = (appIndex?: number): string => {
  const base = `${API_BASE_URL}/auth/login`;
  if (appIndex != null && appIndex > 0) {
    return `${base}?app=${appIndex}`;
  }
  return base;
};

/**
 * Initiate Spotify login by redirecting to backend
 * @param appIndex - Optional app slot for multi-app workaround (see getLoginUrl)
 */
export const login = (appIndex?: number): void => {
  window.location.href = getLoginUrl(appIndex);
};

/**
 * Logout user (call backend endpoint for logging/analytics)
 * Note: JWT logout is primarily client-side, but calling backend is good for analytics
 */
export const logout = async (): Promise<void> => {
  try {
    // Call backend logout endpoint (optional, for logging purposes)
    await fetchWithAuth('/auth/logout', {
      method: 'POST',
    });
  } catch (error) {
    // Ignore errors - logout should succeed even if backend call fails
    logger.warn('Backend logout call failed:', error);
  } finally {
    // Always remove token client-side
    removeToken();
  }
};

/**
 * Get user statistics
 */
export const getUserStats = async (): Promise<UserStats> => {
  const response = await fetchWithAuth('/users/stats');
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch user stats');
  }

  return data.stats;
};

/**
 * Update user profile
 */
export const updateUserProfile = async (updates: {
  displayName?: string;
  notificationPreferences?: Partial<NotificationPreferences>;
}): Promise<User> => {
  const response = await fetchWithAuth('/users/profile', {
    method: 'PUT',
    body: JSON.stringify(updates),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to update profile');
  }

  const user = data.user;
  return {
    _id: user._id,
    id: user._id,
    spotifyId: user.spotifyId,
    displayName: user.displayName,
    email: user.email,
    profileImage: user.profileImage,
    groups: user.groups || [],
    isActive: user.isActive,
    notificationPreferences: user.notificationPreferences,
  };
};

// ==================== GROUP OPERATIONS ====================

/**
 * Get all user's groups
 */
export const getUserGroups = async (): Promise<Group[]> => {
  const response = await fetchWithAuth('/groups');
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch groups');
  }

  return data.groups.map((group: any) => ({
    ...group,
    id: group._id
  }));
};

/**
 * Get group by ID
 */
export const getGroupById = async (groupId: string): Promise<Group> => {
  const response = await fetchWithAuth(`/groups/${groupId}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch group');
  }

  return {
    ...data.group,
    id: data.group._id
  };
};

/**
 * Create new group
 */
export const createGroup = async (groupData: {
  name: string;
  description?: string;
}): Promise<Group> => {
  const response = await fetchWithAuth('/groups', {
    method: 'POST',
    body: JSON.stringify(groupData),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to create group');
  }

  return {
    ...data.group,
    id: data.group._id
  };
};

/**
 * Join group with invite code only (no groupId required)
 */
export const joinGroupByCode = async (inviteCode: string): Promise<Group> => {
  const response = await fetchWithAuth('/groups/join', {
    method: 'POST',
    body: JSON.stringify({ inviteCode }),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to join group');
  }

  return {
    ...data.group,
    id: data.group._id
  };
};

/**
 * Join group with invite code (with groupId - for backward compatibility)
 */
export const joinGroup = async (groupId: string, inviteCode: string): Promise<Group> => {
  const response = await fetchWithAuth(`/groups/${groupId}/join`, {
    method: 'POST',
    body: JSON.stringify({ inviteCode }),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to join group');
  }

  return {
    ...data.group,
    id: data.group._id
  };
};

/**
 * Leave group
 */
export const leaveGroup = async (groupId: string): Promise<{ message: string }> => {
  const response = await fetchWithAuth(`/groups/${groupId}/leave`, {
    method: 'POST',
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to leave group');
  }

  return { message: data.message };
};

/**
 * Delete group (owner only)
 */
export const deleteGroup = async (groupId: string): Promise<{ message: string; groupId: string; groupName: string }> => {
  const response = await fetchWithAuth(`/groups/${groupId}`, {
    method: 'DELETE',
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to delete group');
  }

  return {
    message: data.message,
    groupId: data.data.groupId,
    groupName: data.data.groupName
  };
};

// ==================== INVITE OPERATIONS ====================

/**
 * Create an invite for a group
 */
export const createInvite = async (
  groupId: string,
  invitedUserSpotifyId: string
): Promise<Invite> => {
  const response = await fetchWithAuth(`/groups/${groupId}/invite`, {
    method: 'POST',
    body: JSON.stringify({ invitedUserSpotifyId }),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to create invite');
  }

  return {
    ...data.invite,
    id: data.invite._id
  };
};

/**
 * Accept an invite
 */
export const acceptInvite = async (
  groupId: string,
  inviteId: string
): Promise<Group> => {
  const response = await fetchWithAuth(`/groups/${groupId}/invite/${inviteId}/accept`, {
    method: 'POST',
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to accept invite');
  }

  return {
    ...data.group,
    id: data.group._id
  };
};

/**
 * Decline an invite
 */
export const declineInvite = async (
  groupId: string,
  inviteId: string
): Promise<Invite> => {
  const response = await fetchWithAuth(`/groups/${groupId}/invite/${inviteId}/decline`, {
    method: 'POST',
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to decline invite');
  }

  return {
    ...data.invite,
    id: data.invite._id
  };
};

/**
 * Get all invites for a group
 */
export const getGroupInvites = async (
  groupId: string
): Promise<Invite[]> => {
  const response = await fetchWithAuth(`/groups/${groupId}/invites`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch invites');
  }

  return data.invites.map((invite: any) => ({
    ...invite,
    id: invite._id
  }));
};

/**
 * Get all pending invites for the current user (across all groups)
 */
export const getUserInvites = async (): Promise<Invite[]> => {
  const response = await fetchWithAuth(`/groups/user/invites`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch user invites');
  }

  return data.invites.map((invite: any) => ({
    ...invite,
    id: invite._id
  }));
};

// ==================== SHARE OPERATIONS ====================

/**
 * Share a song to group
 */
export const shareSong = async (
  groupId: string,
  spotifyTrackId: string
): Promise<Share> => {
  const response = await fetchWithAuth('/shares', {
    method: 'POST',
    body: JSON.stringify({ groupId, spotifyTrackId }),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to share song');
  }

  return {
    ...data.share,
    id: data.share._id
  };
};

/**
 * Get group feed
 */
export const getGroupFeed = async (
  groupId: string,
  limit: number = 50,
  offset: number = 0
): Promise<{ shares: Share[]; total: number; limit: number; offset: number }> => {
  const response = await fetchWithAuth(
    `/shares/groups/${groupId}?limit=${limit}&offset=${offset}`
  );
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch group feed');
  }

  return {
    shares: data.shares.map((share: any) => ({
      ...share,
      id: share._id
    })),
    total: data.total,
    limit: data.limit,
    offset: data.offset
  };
};

/**
 * Unheard shares across the signed-in user's groups (or just one), newest first
 */
export const getUnheardShares = async (limit: number = 20, groupId?: string): Promise<UnheardShares> => {
  const response = await fetchWithAuth(`/shares/unheard?limit=${limit}${groupId ? `&groupId=${groupId}` : ''}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch unheard shares');
  }

  return {
    shares: data.shares.map((share: UnheardShares['shares'][number]) => ({ ...share, id: share._id })),
    total: data.total,
    newThisWeek: data.newThisWeek,
    byGroup: data.byGroup,
    oldestAt: data.oldestAt,
  };
};

/**
 * Mark share as listened
 */
export const markAsListened = async (shareId: string): Promise<Share> => {
  const response = await fetchWithAuth(`/shares/${shareId}/listen`, {
    method: 'POST',
  });

  const data = await response.json();

  if (!data.success) {
    // Silently ignore "already listened" — can happen when multiple listeners race
    if (data.message?.includes('already')) return data.share;
    throw new Error(data.message || 'Failed to mark as listened');
  }

  return {
    ...data.share,
    id: data.share._id
  };
};

/**
 * Toggle like on a share
 */
export const toggleLike = async (shareId: string): Promise<Share> => {
  const response = await fetchWithAuth(`/shares/${shareId}/like`, {
    method: 'PUT',
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to toggle like');
  }

  return {
    ...data.share,
    id: data.share._id
  };
};

/**
 * Remove a share from a group
 */
export const removeShare = async (shareId: string): Promise<{ success: boolean; message: string }> => {
  const response = await fetchWithAuth(`/shares/${shareId}`, {
    method: 'DELETE',
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to remove song');
  }

  return { success: true, message: data.message };
};

// ==================== SPOTIFY OPERATIONS ====================

/**
 * Search Spotify tracks. Spotify returns at most 10 per request for
 * development-mode apps (February 2026), so that's the default and the cap.
 */
export const searchSpotifyTracks = async (
  query: string,
  limit: number = 10
): Promise<SpotifyTrack[]> => {
  const response = await fetchWithAuth(
    `/spotify/search?q=${encodeURIComponent(query)}&limit=${limit}`
  );
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to search tracks');
  }

  return data.tracks;
};

/**
 * Get recently played tracks
 */
export const getRecentlyPlayed = async (
  limit: number = 20
): Promise<SpotifyTrack[]> => {
  const response = await fetchWithAuth(`/spotify/recently-played?limit=${limit}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch recently played tracks');
  }

  // Map recently played format to track format
  return data.items.map((item: any) => item.track || item);
};

/**
 * Export group to Spotify collaborative playlist
 * Creates a new collaborative playlist or updates existing one
 */
export interface ExportPlaylistResponse {
  id: string;
  name: string;
  external_urls: { spotify: string };
  tracks: { total: number };
}

export interface ExportPlaylistResult {
  playlist: ExportPlaylistResponse;
  isNewPlaylist: boolean;
  /** True when Spotify refused changes to the old playlist and a new one replaced it. */
  replacedPlaylist: boolean;
  playlistId: string;
  playlistUrl: string | null;
  canModify?: boolean;
}

export const exportGroupToPlaylist = async (
  groupId: string,
  playlistName?: string
): Promise<ExportPlaylistResult> => {
  const response = await fetchWithAuth(`/spotify/groups/${groupId}/export-playlist`, {
    method: 'POST',
    body: JSON.stringify({ playlistName }),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to export playlist');
  }

  return {
    playlist: data.playlist,
    isNewPlaylist: data.isNewPlaylist,
    replacedPlaylist: data.replacedPlaylist === true,
    playlistId: data.playlistId,
    playlistUrl: data.playlistUrl,
    canModify: data.canModify !== false
  };
};

/**
 * Follow a group's collaborative playlist (for non-owners)
 */
export const followGroupPlaylist = async (groupId: string): Promise<{
  playlist: ExportPlaylistResponse;
  playlistId: string;
  playlistUrl: string | null;
}> => {
  const response = await fetchWithAuth(`/spotify/groups/${groupId}/follow-playlist`, {
    method: 'POST',
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to follow playlist');
  }

  return {
    playlist: data.playlist,
    playlistId: data.playlistId,
    playlistUrl: data.playlistUrl
  };
};

/**
 * Transfer playback to a device
 * @param deviceId - Device ID to transfer to
 * @param play - Whether to start/resume playback after transfer (default: false)
 */
export const transferPlayback = async (deviceId: string, play: boolean = false): Promise<{ success: boolean; message: string; data: { deviceId: string } }> => {
  const response = await fetchWithAuth('/player/transfer', {
    method: 'PUT',
    body: JSON.stringify({ device_id: deviceId, play }),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to transfer playback');
  }

  return data;
};

/**
 * Play a specific track on a device
 */
export const playTrack = async (deviceId: string, trackUri: string): Promise<{ success: boolean; message: string; data: { deviceId: string; trackUri: string } }> => {
  const response = await fetchWithAuth('/player/play', {
    method: 'PUT',
    body: JSON.stringify({ device_id: deviceId, track_uri: trackUri }),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to play track');
  }

  return data;
};

/**
 * Get available Spotify Connect devices for the current user
 */
export const getSpotifyDevices = async (): Promise<SpotifyDevice[]> => {
  const response = await fetchWithAuth('/player/devices');
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch Spotify devices');
  }

  return data.devices || [];
};

/**
 * Get current playback state (what's playing on any device)
 */
export const getCurrentPlayback = async (): Promise<{
  device: SpotifyDevice | null;
  item: {
    id: string;
    name: string;
    artists: Array<{ name: string; id: string }>;
    album: {
      name: string;
      images: Array<{ url: string; height: number; width: number }>;
    };
    duration_ms: number;
    external_urls: { spotify: string };
  } | null;
  is_playing: boolean;
  progress_ms: number;
  timestamp: number;
} | null> => {
  const response = await fetchWithAuth('/player/playback');
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch current playback');
  }

  return data.playback;
};

/**
 * Pause playback on active or specified device
 */
export const pausePlayback = async (deviceId?: string): Promise<void> => {
  const response = await fetchWithAuth('/player/pause', {
    method: 'PUT',
    body: JSON.stringify({ device_id: deviceId }),
  });
  const data = await response.json();
  if (!data.success) throw new Error(data.message || 'Failed to pause playback');
};

/**
 * Resume playback on active or specified device
 */
export const resumePlayback = async (deviceId?: string): Promise<void> => {
  const response = await fetchWithAuth('/player/resume', {
    method: 'PUT',
    body: JSON.stringify({ device_id: deviceId }),
  });
  const data = await response.json();
  if (!data.success) throw new Error(data.message || 'Failed to resume playback');
};

/**
 * Skip to next track on active or specified device
 */
export const skipToNext = async (deviceId?: string): Promise<void> => {
  const response = await fetchWithAuth('/player/next', {
    method: 'POST',
    body: JSON.stringify({ device_id: deviceId }),
  });
  const data = await response.json();
  if (!data.success) throw new Error(data.message || 'Failed to skip to next');
};

/**
 * Skip to previous track on active or specified device
 */
export const skipToPrevious = async (deviceId?: string): Promise<void> => {
  const response = await fetchWithAuth('/player/previous', {
    method: 'POST',
    body: JSON.stringify({ device_id: deviceId }),
  });
  const data = await response.json();
  if (!data.success) throw new Error(data.message || 'Failed to skip to previous');
};

/**
 * Seek to a position (ms) in the current track on the active or specified device
 */
export const seekPlayback = async (positionMs: number, deviceId?: string): Promise<void> => {
  const response = await fetchWithAuth('/player/seek', {
    method: 'PUT',
    body: JSON.stringify({ position_ms: Math.max(0, Math.round(positionMs)), device_id: deviceId }),
  });
  const data = await response.json();
  if (!data.success) throw new Error(data.message || 'Failed to seek');
};

// ==================== ANALYTICS OPERATIONS ====================

/**
 * Get group activity (waveform)
 */
export const getGroupActivity = async (
  groupId: string,
  timeRange: '24h' | '7d' | '30d' | 'all' = '30d',
  mode: 'shares' | 'engagement' = 'shares'
): Promise<any[]> => {
  const response = await fetchWithAuth(`/analytics/${groupId}/activity?timeRange=${timeRange}&mode=${mode}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch group activity');
  }

  return data.data;
};

/**
 * Get member vibes (radar chart)
 * @param groupId - Group ID
 * @param timeRange - Optional time range filter ('24h' | '7d' | '30d' | 'all')
 */
export const getMemberVibes = async (groupId: string, timeRange?: string): Promise<any[]> => {
  const url = timeRange ? `/analytics/${groupId}/vibes?timeRange=${timeRange}` : `/analytics/${groupId}/vibes`;
  const response = await fetchWithAuth(url);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch member vibes');
  }

  return data.data;
};

/**
 * Get superlatives (hall of fame) for a period
 */
export const getSuperlatives = async (groupId: string, timeRange: AnalyticsRange = 'all'): Promise<any> => {
  const response = await fetchWithAuth(`/analytics/${groupId}/superlatives?timeRange=${timeRange}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch superlatives');
  }

  return data.data;
};

/**
 * Get taste gravity analytics
 * @param groupId - Group ID
 * @param timeRange - Time range filter ('7d' | '30d' | 'all')
 */
export const getTasteGravity = async (
  groupId: string,
  timeRange: '7d' | '30d' | 'all' = '7d'
): Promise<TasteGravityResponse> => {
  const response = await fetchWithAuth(`/analytics/${groupId}/taste-gravity?timeRange=${timeRange}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch taste gravity');
  }

  return data.data;
};

/**
 * The "You" section of Group Dynamics: numbers about the signed-in member.
 * @param timeZone - IANA zone the streak counts calendar days in
 */
export const getViewerSummary = async (
  groupId: string,
  range: ViewerSummaryRange,
  timeZone: string
): Promise<ViewerSummary> => {
  const params = new URLSearchParams({ range, tz: timeZone });
  const response = await fetchWithAuth(`/analytics/${groupId}/you?${params}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch your numbers');
  }

  return data.data;
};

/**
 * The "Between you" section of Group Dynamics.
 * @param memberId - the other member for the pair view; the server picks one when omitted
 */
export const getBetweenYou = async (
  groupId: string,
  range: ViewerSummaryRange,
  memberId?: string
): Promise<BetweenYou> => {
  const params = new URLSearchParams({ range });
  if (memberId) params.set('member', memberId);
  const response = await fetchWithAuth(`/analytics/${groupId}/between?${params}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch Between you');
  }

  return data.data;
};

/**
 * Get listener reflex analytics
 * @param groupId - Group ID
 * @param range - Time range: '24h' | '7d' | '30d' | 'all'
 * @param mode - 'received' (Listening) | 'shared' (Sharing)
 */
export const getListenerReflex = async (
  groupId: string,
  range: string = '30d',
  mode: string = 'received'
): Promise<ListenerReflexData> => {
  const response = await fetchWithAuth(
    `/analytics/${groupId}/listener-reflex?range=${range}&mode=${mode}`
  );
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch listener reflex data');
  }

  return data.data;
};

/**
 * Get AI-generated insights for analytics sections
 * @param groupId - Group ID
 * @param type - Insight type: 'reflex'
 * @param timeRange - Time range
 * @param mode - Analysis mode (for reflex type)
 */
export const getAiInsights = async (
  groupId: string,
  type: string,
  timeRange: string,
  mode?: string
): Promise<{ type: string; generated: boolean; cachedAt?: string; insights: Record<string, string> | null }> => {
  const params = new URLSearchParams({ type, timeRange });
  if (mode) params.set('mode', mode);

  const response = await fetchWithAuth(`/analytics/${groupId}/ai-insights?${params}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch AI insights');
  }

  return data.data;
};

// ==================== NOTIFICATION OPERATIONS ====================

export const getNotifications = async () => {
  const response = await fetchWithAuth('/notifications');
  const data = await response.json();
  if (!data.success) throw new Error(data.message || 'Failed to fetch notifications');
  return data.notifications;
};

export const markNotificationRead = async (id: string): Promise<void> => {
  await fetchWithAuth(`/notifications/${id}/read`, { method: 'PUT' });
};

export const markAllNotificationsRead = async (): Promise<void> => {
  await fetchWithAuth('/notifications/read-all', { method: 'PUT' });
};

// ==================== GROUP SETTINGS OPERATIONS ====================

/**
 * Get group settings
 */
export const getGroupSettings = async (groupId: string): Promise<GroupSettings> => {
  const response = await fetchWithAuth(`/groups/${groupId}/settings`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch group settings');
  }

  return data.data;
};

/**
 * Update group settings
 */
export const updateGroupSettings = async (
  groupId: string,
  updates: { name?: string; description?: string }
): Promise<GroupSettings> => {
  const response = await fetchWithAuth(`/groups/${groupId}/settings`, {
    method: 'PATCH',
    body: JSON.stringify(updates),
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to update group settings');
  }

  return data.data;
};

/**
 * Remove a member from a group
 */
export const removeGroupMember = async (
  groupId: string,
  memberId: string
): Promise<{ success: boolean; message: string }> => {
  const response = await fetchWithAuth(`/groups/${groupId}/members/${memberId}`, {
    method: 'DELETE',
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to remove member');
  }

  return { success: true, message: data.message };
};

/**
 * "The songs" cards of Group Dynamics: what the signed-in member is
 * sleeping on, what the group slept on, and group records.
 * @param timeZone - IANA zone the streak counts calendar days in
 */
export const getSongsSummary = async (
  groupId: string,
  range: ViewerSummaryRange,
  timeZone: string
): Promise<SongsSummary> => {
  const params = new URLSearchParams({ range, tz: timeZone });
  const response = await fetchWithAuth(`/analytics/${groupId}/songs?${params}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch the songs');
  }

  return data.data;
};

/**
 * "The songs" in Group Dynamics: each share in the period with its listens.
 * @param shareId - a share to include even when it's older than the period
 */
export const getSongs = async (
  groupId: string,
  range: SongsRange,
  shareId: string | null
): Promise<SongsResponse> => {
  const params = new URLSearchParams({ range });
  if (shareId) params.set('share', shareId);
  const response = await fetchWithAuth(`/analytics/${groupId}/song-journey?${params}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch the songs');
  }

  return data.data;
};

/**
 * Golden hour and group streak in Group Dynamics.
 * @param timeZone - IANA zone the weekdays, hours and days are counted in
 */
export const getGoldenHour = async (
  groupId: string,
  range: GoldenHourRange,
  timeZone: string
): Promise<GoldenHour> => {
  const params = new URLSearchParams({ range, tz: timeZone });
  const response = await fetchWithAuth(`/analytics/${groupId}/golden-hour?${params}`);
  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || 'Failed to fetch golden hour');
  }

  return data.data;
};
