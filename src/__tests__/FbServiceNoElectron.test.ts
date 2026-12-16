describe('FB Service import graph', () => {
  it('does not load electron or Deplao-only singletons', () => {
    jest.resetModules();
    for (const m of [
      'electron',
      '../services/database/DatabaseService',
      '../utils/app/WorkspaceManager',
      '../services/secure/SecureSettingsService',
      '../services/facebook/FacebookService',
      '../services/event/EventBroadcaster',
    ]) {
      jest.doMock(m, () => { throw new Error(`${m} loaded`); });
    }
    expect(() => require('../fbservice/app/ServiceApp')).not.toThrow();
    expect(() => require('../fbservice/http/ApiServer')).not.toThrow();
    expect(() => require('../fbservice/main')).not.toThrow();
  });
});
