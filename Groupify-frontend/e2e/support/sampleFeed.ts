// Signed-in group feed with sample data and no backend: every /api/v1 call
// is answered here. Shared by the feed e2e specs.
import { expect, type Page } from '@playwright/test';

const me = { _id: 'u1', spotifyId: 's1', displayName: 'Sample User', email: null, profileImage: null, groups: ['g1'], isActive: true };
const friend = { _id: 'u2', displayName: 'Test Friend', profileImage: null };
const other = { _id: 'u4', displayName: 'Other Member', profileImage: null };
const group = { _id: 'g1', name: 'Sample Group', description: '', createdBy: me, members: [me, friend, other], inviteCode: 'ABC123', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const second = { ...group, _id: 'g2', name: 'Second Group', inviteCode: 'DEF456' };
const at = '2026-01-01T00:00:00.000Z';
// Each listener heard it 4 minutes after the one before (timeToListen, ms).
const heard = (...users: object[]) => users.map((user, i) => ({ user, listenedAt: at, timeToListen: (i + 1) * 240_000 }));
// 1: shared by me, heard by one of two. 2: shared by a friend, unheard by me.
// 3: shared by me, heard by everyone, liked by me.
const variants = [
  { sharedBy: me, listeners: heard(friend), likes: [] as { user: object; likedAt: string }[] },
  { sharedBy: friend, listeners: heard(other), likes: [] },
  { sharedBy: me, listeners: heard(friend, other), likes: [{ user: me, likedAt: at }] },
];
const share = (i: number) => {
  const v = variants[(i - 1) % variants.length];
  return {
    _id: `sh${i}`, group: 'g1', sharedBy: v.sharedBy, spotifyTrackId: `t${i}`,
    trackName: `Sample Track ${i}`, artistName: 'Sample Artist', albumName: 'Sample Album',
    trackImage: null, trackPreviewUrl: null, trackExternalUrl: `https://open.spotify.com/track/t${i}`, durationMs: 200000,
    genres: [], listeners: v.listeners, listenCount: v.listeners.length, likes: v.likes, likeCount: v.likes.length,
    createdAt: at, updatedAt: at,
  };
};

// The "You" section of Group Dynamics for the sample user.
const youSummary = {
  range: '30d', role: { id: 'crowd_pleaser', title: 'Crowd Pleaser', reason: '2 of your 3 shares were listened to by everyone, the most in the group.' },
  previousRole: { id: 'sharer', title: 'Sharer' }, hitRate: { hits: 2, total: 3 }, streak: { longest: 2, record: 4 },
  bestShare: { shareId: 'sh3', trackName: 'Sample Track 3', artistName: 'Sample Artist', listens: 2, likes: 1, others: 2 },
  discovery: { artists: 1, resharedByOthers: 0 },
  reflex: { youPlayMs: 240_000, groupPlayMs: 480_000, yoursPlayedMs: 360_000, groupYoursPlayedMs: 300_000 },
};

// "The songs" cards of Group Dynamics for the sample user. Dates are
// relative so "2 days ago" stays true.
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const songRow = (i: number, sharedBy: { _id: string; displayName: string }, days: number) => ({
  shareId: `sh${i}`, spotifyTrackId: `t${i}`, trackName: `Sample Track ${i}`, artistName: 'Sample Artist',
  trackImage: null, sharedBy: { id: sharedBy._id, displayName: sharedBy.displayName }, sharedAt: daysAgo(days),
});
const songsSummary = {
  range: '30d',
  sleepingOn: { shares: [songRow(2, friend, 2), songRow(5, other, 3), songRow(8, friend, 5)], total: 4 },
  sleptOn: { shares: [songRow(4, me, 6)], total: 1, others: 2 },
  records: {
    fastestFullListen: { ...songRow(3, me, 9), ms: 38 * 60_000 },
    mostLiked: { ...songRow(6, friend, 12), likes: 2, others: 2 },
    longestStreak: { days: 4 },
  },
};

// "Between you" for the sample user. The pair follows ?member=, so picking the
// other member in the screen shows a different verdict.
const betweenYou = (member: string | null) => {
  const pairs: Record<string, object> = {
    u2: { member: 'u2', theirShares: 4, youLiked: 3, yourShares: 5, theyLiked: 3, verdict: { id: 'closest_match' }, previousVerdict: { id: 'common_ground' } },
    u4: { member: 'u4', theirShares: 6, youLiked: 1, yourShares: 5, theyLiked: 3, verdict: { id: 'one_sided', leaning: 'them' }, previousVerdict: { id: 'too_early' } },
  };
  return {
    range: '30d',
    members: [other, friend].map(({ _id, displayName, profileImage }) => ({ userId: _id, displayName, profileImage })),
    pair: pairs[member ?? 'u2'],
    biggestFan: { members: ['u4'], listens: 4, likes: 3, yourShares: 5 },
    tastemaker: { members: ['u2'], liked: 3, shares: 4 },
  };
};

// Golden hour for the sample group: busiest on Thursday evening.
// Rows are Monday first; columns are 00-04, 04-08, 08-12, 12-16, 16-20, 20-24.
const goldenHour = {
  range: '30d',
  buckets: [
    { id: 'late_night', label: 'Late night', startHour: 0, endHour: 4 },
    { id: 'early_morning', label: 'Early morning', startHour: 4, endHour: 8 },
    { id: 'morning', label: 'Morning', startHour: 8, endHour: 12 },
    { id: 'afternoon', label: 'Afternoon', startHour: 12, endHour: 16 },
    { id: 'evening', label: 'Evening', startHour: 16, endHour: 20 },
    { id: 'night', label: 'Night', startHour: 20, endHour: 24 },
  ],
  shares: [[0, 0, 1, 0, 2, 1], [0, 0, 0, 1, 1, 0], [0, 0, 1, 0, 2, 2], [0, 0, 0, 1, 4, 2], [1, 0, 0, 0, 1, 3], [1, 0, 1, 2, 1, 2], [0, 0, 2, 1, 0, 1]],
  listens: [[0, 1, 2, 1, 3, 2], [0, 0, 1, 2, 2, 1], [0, 0, 1, 1, 3, 3], [0, 1, 1, 2, 6, 3], [2, 0, 0, 1, 2, 4], [2, 0, 2, 3, 1, 3], [1, 0, 3, 2, 1, 1]],
  totals: { shares: 34, listens: 64 },
  streak: { current: 6, longest: 9, record: 14 },
};

// Listener Reflex for the sample group, by mode ('received' is Listening,
// 'shared' is Sharing). Medians and buckets agree with each other.
const reflexMember = (u: { _id: string; displayName: string }, listens: number, medianMs: number | null, timing: number[]) => ({
  userId: u._id, displayName: u.displayName, avatarUrl: null, listens, medianMs, p25Ms: medianMs, p75Ms: medianMs,
  category: medianMs === null ? null : 'quick', listenRatio: listens / 6,
  timing: { sameHour: timing[0], sameDay: timing[1], withinWeek: timing[2], later: timing[3] },
});
const reflexAnswer = (mode: 'received' | 'shared') => {
  const users = mode === 'received'
    ? [reflexMember(me, 5, 240_000, [4, 1, 0, 0]), reflexMember(friend, 6, 9_000_000, [1, 3, 2, 0]), reflexMember(other, 3, 259_200_000, [0, 0, 2, 1])]
    : [reflexMember(me, 4, 360_000, [3, 1, 0, 0]), reflexMember(friend, 3, 86_400_000, [0, 1, 2, 0]), reflexMember(other, 0, null, [0, 0, 0, 0])];
  return {
    groupId: 'g1', range: '30d', mode, generatedAt: at, buckets: { instant: [], quick: [], slow: [], longTail: [] }, users,
    ringData: users.map((u) => ({ userId: u.userId, points: u.medianMs === null ? [] : Array.from({ length: u.listens }, (_, i) => ({ ms: u.medianMs, listenedAt: new Date(Date.parse(at) + i * 4 * 86_400_000).toISOString() })) })),
    summary: { groupMedianMs: users[1].medianMs, instantReactorCount: 1, totalSharesInRange: 6 },
  };
};

// Resonance Frequency: 30 daily buckets with a peak on day 18.
const activity = Array.from({ length: 30 }, (_, i) => {
  const shares = [0, 1, 2, 1, 0, 3, 1][i % 7] + (i === 17 ? 3 : 0);
  return { timestamp: new Date(Date.UTC(2026, 0, i + 1)).toISOString(), shares, activity: shares * 3 + (i % 4) };
});
// Hall of Fame: the sample user holds two of the four titles (none in 7d).
const superlatives = {
  trendsetter: { user: friend, value: 5 },
  hypeMan: { user: me, value: 4 },
  dj: { user: me, value: 3 },
  diehard: { user: other, value: 6 },
};
// Taste Gravity: the sample user is closest to the friend.
const tasteGravity = {
  nodes: [
    { id: 'u1', name: me.displayName, img: null, mass: 0.8, topArtists: ['Sample Artist', 'Another Artist'] },
    { id: 'u2', name: friend.displayName, img: null, mass: 0.6, topArtists: ['Sample Artist'] },
    { id: 'u4', name: other.displayName, img: null, mass: 0.4, topArtists: ['Third Artist'] },
  ],
  links: [
    { source: 'u1', target: 'u2', gravity: 0.8, reasons: ['Shared Artists: Sample Artist'] },
    { source: 'u1', target: 'u4', gravity: 0.35, reasons: ['Shared Artists: Another Artist'] },
    { source: 'u2', target: 'u4', gravity: 0.2, reasons: ['Shared Artists: Third Artist'] },
  ],
  insights: [],
};

// "The songs" of Group Dynamics: shares 1 to 3 as in the feed, plus older
// sample shares so the picker's list scrolls. Waits are in ms.
const MIN = 60_000;
const songAt = (daysAgo: number) => new Date(Date.UTC(2026, 10, 27 - daysAgo, 18)).toISOString();
const song = (i: number, sharedBy: string | null, listens: [string, number][], daysAgo: number) => {
  const audience = [me, friend, other].filter((m) => m._id !== sharedBy).length;
  return {
    shareId: `sh${i}`, trackName: `Sample Track ${i}`, artistName: i % 2 ? 'Sample Artist' : 'Another Artist', trackImage: null,
    sharedBy, sharedAt: songAt(daysAgo), audience, listens: listens.map(([memberId, afterMs]) => ({ memberId, afterMs })),
    spreadMs: listens.length === audience ? listens.at(-1)![1] : null,
  };
};
const songs = {
  range: 'all', viewerId: 'u1',
  members: [me, friend, other].map((m) => ({ id: m._id, displayName: m.displayName, profileImage: null })),
  songs: [
    song(1, 'u1', [['u2', 4 * MIN]], 0),
    song(2, 'u2', [['u4', 4 * MIN]], 1),
    song(3, 'u1', [['u2', 4 * MIN], ['u4', 8 * MIN]], 2),
    ...Array.from({ length: 12 }, (_, k) => song(k + 4, k % 3 === 0 ? null : k % 3 === 1 ? 'u2' : 'u4',
      k % 2 ? [['u1', (k + 1) * 45 * MIN], ['u2', (k + 2) * 180 * MIN]] : [['u1', (k + 1) * 30 * MIN]], k + 3)),
  ],
};

// `olderUnheard` makes the group bigger than the feed's first page: the feed
// reports that many more shares than it returns, and they are all unheard
// friend shares from 2025, served only by GET /shares/unheard?groupId=g1.
const olderShare = (i: number) => ({
  ...share(1), _id: `old${i}`, spotifyTrackId: `o${i}`, trackName: `Older Track ${i}`,
  sharedBy: friend, listeners: [], listenCount: 0, likes: [], likeCount: 0,
  group: { _id: 'g1', name: 'Sample Group' }, createdAt: `2025-0${i}-01T00:00:00.000Z`, updatedAt: at,
});

export async function openSampleFeed(page: Page, opts: { theme: 'light' | 'dark'; pendingInvite?: boolean; secondGroup?: boolean; olderUnheard?: number; olderUnheardFails?: boolean; tour?: boolean }) {
  const invites = opts.pendingInvite
    ? [{ _id: 'i1', group: 'g1', invitedBy: me, invitedUser: { _id: 'u3', displayName: 'Invited Person', profileImage: null }, status: 'pending', createdAt: '2026-01-01T00:00:00.000Z' }]
    : [];
  const token = 'x.' + Buffer.from(JSON.stringify({ id: 'u1', exp: 4102444800 })).toString('base64url') + '.y';
  await page.addInitScript(([t, theme, tour]) => {
    localStorage.setItem('groupify_token', t);
    localStorage.setItem('groupify-theme', theme);
    // The first-run tour covers the feed; skip it unless the spec is about it.
    if (!tour) localStorage.setItem('groupify_tour_completed', 'true');
  }, [token, opts.theme, opts.tour ?? false] as const);
  const shares = [1, 2, 3].map(share);
  const older = Array.from({ length: opts.olderUnheard ?? 0 }, (_, i) => olderShare(i + 1));
  await page.route('**/api/v1/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let json: unknown = { success: true, groups: [], invites: [], notifications: [], devices: [] };
    const like = path.match(/\/shares\/(sh\d+)\/like$/);
    if (like) {
      // Toggle the sample user's like, as the backend does.
      const s = shares.find((x) => x._id === like[1])!;
      s.likes = s.likes.some((l) => l.user === me) ? s.likes.filter((l) => l.user !== me) : [...s.likes, { user: me, likedAt: at }];
      s.likeCount = s.likes.length;
      json = { success: true, share: s };
    } else if (path.includes('/shares/groups/g1')) json = { success: true, shares, total: shares.length + older.length, limit: 50, offset: 0 };
    else if (path.endsWith('/shares/unheard') && url.searchParams.get('groupId') === 'g1') {
      if (opts.olderUnheardFails) return route.fulfill({ status: 500, json: { success: false, message: 'Server error' } });
      // The group's unheard: share 2 from the first page, plus the older ones.
      const unheard = [shares[1], ...older];
      json = { success: true, shares: unheard, total: unheard.length, newThisWeek: 0, byGroup: { g1: unheard.length }, oldestAt: older.at(-1)?.createdAt ?? at };
    }
    else if (path.endsWith('/analytics/g1/you')) json = { success: true, data: youSummary };
    else if (path.endsWith('/analytics/g1/song-journey')) json = { success: true, data: songs };
    else if (path.endsWith('/analytics/g1/songs')) json = { success: true, data: songsSummary };
    else if (path.endsWith('/analytics/g1/between')) json = { success: true, data: betweenYou(url.searchParams.get('member')) };
    else if (path.endsWith('/analytics/g1/listener-reflex')) json = { success: true, data: reflexAnswer(url.searchParams.get('mode') === 'shared' ? 'shared' : 'received') };
    else if (path.endsWith('/analytics/g1/activity')) json = { success: true, data: activity };
    // Nobody earned a title in the last 7 days, so that period shows the empty card.
    else if (path.endsWith('/analytics/g1/superlatives')) json = { success: true, data: url.searchParams.get('timeRange') === '7d' ? {} : superlatives };
    else if (path.endsWith('/analytics/g1/taste-gravity')) json = { success: true, data: tasteGravity };
    else if (path.endsWith('/analytics/g1/golden-hour')) json = { success: true, data: goldenHour };
    else if (path.endsWith('/auth/me')) json = { success: true, user: me };
    else if (path.includes('/shares/groups/g2')) json = { success: true, shares: [], total: 0, limit: 50, offset: 0 };
    else if (path.endsWith('/groups')) json = { success: true, groups: opts.secondGroup ? [group, second] : [group] };
    else if (path.endsWith('/groups/g2')) json = { success: true, group: second };
    else if (path.endsWith('/groups/g1')) json = { success: true, group };
    else if (path.endsWith('/groups/g1/invites')) json = { success: true, invites };
    return route.fulfill({ json });
  });
  // Sign-in can settle on the dashboard first; go to the feed until it sticks.
  const search = page.getByPlaceholder(/Search and add a track/);
  await expect(async () => {
    if (new URL(page.url()).pathname !== '/groups/g1') await page.goto('/groups/g1');
    await expect(search).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 20000 });
}
