import { DEFAULT_OPT_OUT_LINE, isOptOutReply, matchOptOut, normalizeReply, withOptOutLine } from '../shared/crm/spread/optOut';

describe('spread opt-out', () => {
  it('normalizes replies', () => {
    expect(normalizeReply('  Không!  ')).toBe('khong');
    expect(normalizeReply('Đừng   nhắn.')).toBe('dung nhan');
  });

  it('detects opt-out replies', () => {
    expect(isOptOutReply('Không')).toBe(true);
    expect(isOptOutReply('  ko ')).toBe(true);
    expect(isOptOutReply('STOP')).toBe(true);
    expect(isOptOutReply('Dừng')).toBe(true);
    expect(isOptOutReply('không muốn nhận nữa ạ')).toBe(true);
    expect(isOptOutReply('không biết giá bao nhiêu?')).toBe(false);
    expect(isOptOutReply('ok')).toBe(false);
    expect(isOptOutReply('')).toBe(false);
  });

  it('appends the opt-out line once', () => {
    expect(withOptOutLine('Chào {name}', true)).toBe(`Chào {name}\n\n${DEFAULT_OPT_OUT_LINE}`);
    expect(withOptOutLine(`Chào\n\n${DEFAULT_OPT_OUT_LINE}`, true)).toBe(`Chào\n\n${DEFAULT_OPT_OUT_LINE}`);
    expect(withOptOutLine('Chào', false)).toBe('Chào');
    expect(withOptOutLine('Chào', true, 'Nhắn stop nhé')).toBe('Chào\n\nNhắn stop nhé');
  });

  it('falls back to the default line when the opt-out line is empty', () => {
    expect(withOptOutLine('Chào', true, '')).toBe(`Chào\n\n${DEFAULT_OPT_OUT_LINE}`);
    expect(withOptOutLine('Chào', true, '   ')).toBe(`Chào\n\n${DEFAULT_OPT_OUT_LINE}`);
    expect(withOptOutLine('Chào', true, null)).toBe(`Chào\n\n${DEFAULT_OPT_OUT_LINE}`);
    expect(withOptOutLine('Chào', false, '')).toBe('Chào');
  });

  it('matches opt-out only from spread targets after send', () => {
    const t = [{ claimedUid: 'u1', sentAt: 1000, status: 'sent' }];
    expect(matchOptOut({ isSelf: false, uidFrom: 'u1', ts: 2000, text: 'không' }, t)).toBe(true);
    expect(matchOptOut({ isSelf: false, uidFrom: 'u1', ts: 500, text: 'không' }, t)).toBe(false);
    expect(matchOptOut({ isSelf: false, uidFrom: 'u9', ts: 2000, text: 'không' }, t)).toBe(false);
    expect(matchOptOut({ isSelf: true, uidFrom: 'u1', ts: 2000, text: 'không' }, t)).toBe(false);
    expect(matchOptOut({ isSelf: false, uidFrom: 'u1', ts: 2000, text: 'ok' }, t)).toBe(false);
  });
});
