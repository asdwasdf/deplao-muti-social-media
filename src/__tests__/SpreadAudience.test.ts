import { collectAudience, roleFromGroupInfo } from '../shared/crm/spread/audience';

const p = (o: any = {}) => ({ groupId: 'g1', uid: 'u1', globalId: 'T1', displayName: 'A', avatar: 'a.png', accountStatus: 0, role: 0, ...o });
const opts = { excludeUids: new Set<string>(), excludeAdmins: false };

describe('collectAudience', () => {
  it('dedupes by globalId and merges group_ids', () => {
    const r = collectAudience([p(), p({ groupId: 'g2' })], opts);
    expect(r).toHaveLength(1);
    expect(r[0].group_ids).toEqual(['g1', 'g2']);
    expect(r[0].global_id).toBe('T1');
    expect(r[0].source_uid).toBe('u1');
  });
  it('drops empty globalId', () => { expect(collectAudience([p({ globalId: '' })], opts)).toHaveLength(0); });
  it('drops accountStatus != 0', () => { expect(collectAudience([p({ accountStatus: 1 })], opts)).toHaveLength(0); });
  it('drops excluded uids', () => {
    expect(collectAudience([p()], { ...opts, excludeUids: new Set(['u1']) })).toHaveLength(0);
  });
  it('drops admins only when excludeAdmins', () => {
    expect(collectAudience([p({ role: 1 })], opts)).toHaveLength(1);
    expect(collectAudience([p({ role: 1 })], { ...opts, excludeAdmins: true })).toHaveLength(0);
  });
  it('drops members whose token belongs to one of the user\'s own accounts', () => {
    expect(collectAudience([p(), p({ uid: 'u2', globalId: 'T2' })], { ...opts, excludeGlobalIds: new Set(['T1']) }).map(m => m.global_id)).toEqual(['T2']);
  });
});

describe('roleFromGroupInfo', () => {
  const g = { creatorId: 'c1', adminIds: ['a1', 2] };
  it('marks the creator and admins', () => {
    expect(roleFromGroupInfo('c1', g)).toBe(1);
    expect(roleFromGroupInfo('a1', g)).toBe(1);
    expect(roleFromGroupInfo('2', g)).toBe(1);
    expect(roleFromGroupInfo('m1', g)).toBe(0);
  });
  it('treats missing info as a plain member', () => {
    expect(roleFromGroupInfo('c1', undefined)).toBe(0);
    expect(roleFromGroupInfo('c1', {})).toBe(0);
    expect(roleFromGroupInfo('', g)).toBe(0);
  });
});
