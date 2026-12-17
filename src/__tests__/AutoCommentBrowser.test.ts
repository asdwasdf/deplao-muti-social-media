jest.mock('../services/facebook/AccountBrowserService', () => ({ __esModule: true, default: {} }));

import { commentLines, isCreateCommentRequest, isReactRequest, parseCreateCommentResponse, reactionState } from '../services/facebook/autoCommentBrowser';

describe('isCreateCommentRequest', () => {
  it('matches the browser create-comment GraphQL request only', () => {
    expect(isCreateCommentRequest('https://www.facebook.com/api/graphql/', 'fb_api_req_friendly_name=useCometUFICreateCommentMutation&doc_id=1')).toBe(true);
    expect(isCreateCommentRequest('https://www.facebook.com/api/graphql/', 'fb_api_req_friendly_name=GroupsCometFeedRegularStoriesPaginationQuery')).toBe(false);
    expect(isCreateCommentRequest('https://www.facebook.com/ajax/bz', 'fb_api_req_friendly_name=useCometUFICreateCommentMutation')).toBe(false);
  });
});

describe('parseCreateCommentResponse', () => {
  it('returns the new comment id', () => {
    const body = 'for (;;);' + JSON.stringify({ data: { comment_create: { feedback_comment_edge: { node: { id: 'Y29tbWVudDox' } } } } }) + '\n{"label":"x"}';
    expect(parseCreateCommentResponse(body)).toEqual({ success: true, commentId: 'Y29tbWVudDox' });
  });

  it('reports the GraphQL error message', () => {
    const body = JSON.stringify({ errors: [{ message: 'You can\'t comment right now' }], data: { comment_create: null } });
    expect(parseCreateCommentResponse(body)).toEqual({ success: false, error: 'Facebook từ chối comment: You can\'t comment right now' });
  });

  it('fails on unreadable or empty answers', () => {
    expect(parseCreateCommentResponse('<html>').success).toBe(false);
    expect(parseCreateCommentResponse('{"data":{}}')).toEqual({ success: false, error: 'Facebook không trả về comment mới' });
  });
});

describe('commentLines', () => {
  it('splits on any newline style and keeps empty lines', () => {
    expect(commentLines('a\r\nb\n\nc')).toEqual(['a', 'b', '', 'c']);
  });
});

describe('liking', () => {
  it('tells an unliked post from one already carrying any reaction', () => {
    expect(['Thích', 'Like', "React with Like to Trang Phạm's post"].map(reactionState)).toEqual(['none', 'none', 'none']);
    expect(['Gỡ Thích', 'Gỡ Yêu thích', 'Remove Like', "Remove Like from Trang Phạm's post", 'Change Love reaction'].map(reactionState)).toEqual(Array(5).fill('reacted'));
    expect(['Bày tỏ cảm xúc', 'Gỡ ảnh', 'Thích: 12 người', 'Like: 1 person', "React to Trang Phạm's post", "React with Like to Trang Phạm's comment", '', null].map(reactionState)).toEqual(Array(8).fill(null));
  });
  it('recognises the reaction request', () => {
    expect(isReactRequest('https://www.facebook.com/api/graphql/', 'fb_api_req_friendly_name=CometUFIFeedbackReactMutation')).toBe(true);
    expect(isReactRequest('https://www.facebook.com/api/graphql/', 'fb_api_req_friendly_name=useCometUFICreateCommentMutation')).toBe(false);
  });
});
