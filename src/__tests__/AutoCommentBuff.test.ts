import {
  BUFF_PHRASES, buildGroupMemberUrl, extractMemberPosts, extractUserId,
  parseTargetUser, pickBuffPhrase, selectBuffPosts,
} from '../services/facebook/autoCommentBuff';

const G = '548721893889172';
const U = '100012345678901';
const NOW = 1_800_000_000_000;
const HOUR = 3600_000;

function story(id: string, author: string, atMs: number | null, extra: any = {}) {
  return {
    __typename: 'Story', post_id: id,
    comet_sections: {
      content: { story: { actors: [{ __typename: 'User', id: author }], ...extra } },
      context_layout: { story: { comet_sections: { metadata: [{ story: {
        ...(atMs ? { creation_time: Math.floor(atMs / 1000) } : {}),
        url: `https://www.facebook.com/groups/${G}/posts/${id}/`,
      } }] } } },
    },
  };
}
const page = (...nodes: any[]) =>
  `<html><script type="application/json" data-sjs>${JSON.stringify({ require: [nodes] })}</script></html>`;

test('parseTargetUser reads ids, vanity names and profile links', () => {
  expect(parseTargetUser(` ${U} `)).toBe(U);
  expect(parseTargetUser('nguyen.van.a')).toBe('nguyen.van.a');
  expect(parseTargetUser('https://www.facebook.com/nguyen.van.a?mibextid=x')).toBe('nguyen.van.a');
  expect(parseTargetUser(`facebook.com/profile.php?id=${U}`)).toBe(U);
  expect(parseTargetUser(`https://m.facebook.com/groups/${G}/user/${U}/`)).toBe(U);
  expect(parseTargetUser(`https://www.facebook.com/people/Nguyen-A/${U}/`)).toBe(U);
});

test('parseTargetUser rejects links that do not name a person', () => {
  for (const bad of ['', 'https://www.facebook.com/share/abc/', `https://www.facebook.com/groups/${G}/`, 'https://evil.com/nguyen.van.a', 'facebook.com', 'Nguyễn Văn A']) {
    expect(parseTargetUser(bad)).toBe('');
  }
});

test('extractUserId takes the id of that vanity name, not the viewer', () => {
  expect(extractUserId(`{"USER_ID":"999"} {"userVanity":"nguyen.van.a","userID":"${U}"}`, 'nguyen.van.a')).toBe(U);
  expect(extractUserId('{"USER_ID":"999","userID":"999"}', 'nguyen.van.a')).toBe('');
});

test('member url', () => expect(buildGroupMemberUrl(G, U)).toBe(`https://www.facebook.com/groups/${G}/user/${U}/`));

test('extractMemberPosts reads posts from page scripts and GraphQL lines', () => {
  const html = page(story('111', U, NOW)) + '\n' + JSON.stringify({ data: { node: story('222', U, NOW - HOUR) } });
  expect(extractMemberPosts(html, G, U)).toEqual([
    { postId: '111', groupId: G, timestamp: NOW },
    { postId: '222', groupId: G, timestamp: NOW - HOUR },
  ]);
});

test('posts of others, without a time, or of another group are left out', () => {
  expect(extractMemberPosts(page(story('1', '42', NOW), story('2', U, null)), G, U)).toEqual([]);
  expect(extractMemberPosts(page(story('1', U, NOW)), '777', U)).toEqual([]);
});

test('a group with a custom address in its links is recognised by its id', () => {
  const s: any = story('111', U, NOW);
  s.comet_sections.context_layout.story.comet_sections.metadata[0].story.url = 'https://www.facebook.com/groups/hoi.me-bim/permalink/111/';
  const to = { to: { __typename: 'Group', id: G, url: 'https://www.facebook.com/groups/hoi.me-bim/' } };
  expect(extractMemberPosts(page(s, to), G, U).map((p) => p.postId)).toEqual(['111']);
  expect(extractMemberPosts(page(s), G, U)).toEqual([]);
});

test('a shared story never lends its author or time to the post', () => {
  const shared = { attached_story: { post_id: '9', actors: [{ id: U }], creation_time: Math.floor(NOW / 1000) } };
  expect(extractMemberPosts(page(story('1', '42', NOW, shared)), G, U)).toEqual([]);
  expect(extractMemberPosts(page(story('1', U, null, shared)), G, U)).toEqual([]);
});

describe('selectBuffPosts', () => {
  const post = (postId: string, ageH: number) => ({ postId, groupId: G, timestamp: NOW - ageH * HOUR });
  const ids = (posts: any[], history = new Map(), limit = 5) => selectBuffPosts(posts, history, { now: NOW, limit }).map((p) => p.postId);

  test('takes the 5 newest, newest first, however often they were commented', () => {
    const posts = [post('f', 6), post('a', 1), post('c', 3), post('b', 2), post('e', 5), post('d', 4)];
    expect(ids(posts, new Map([['a', { comments: Array(30).fill('Up'), failures: 0 }]]))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
  test('ignores posts older than 24 h', () => expect(ids([post('a', 24.1), post('b', 23)])).toEqual(['b']));
  test('a post that keeps failing makes room for the next one', () =>
    expect(ids([post('a', 1), post('b', 2)], new Map([['a', { comments: [], failures: 3 }]]), 1)).toEqual(['b']));
});

test('pickBuffPhrase avoids phrases already used, then starts over', () => {
  const left = BUFF_PHRASES[3];
  expect(pickBuffPhrase(BUFF_PHRASES.filter((p) => p !== left), () => 0.99)).toBe(left);
  expect(BUFF_PHRASES).toContain(pickBuffPhrase([...BUFF_PHRASES], () => 0.5));
});
