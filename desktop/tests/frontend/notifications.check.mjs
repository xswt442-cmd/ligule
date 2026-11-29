import assert from 'node:assert/strict';
import { defaultNotifications, NOTIFICATION_KINDS, notificationOf, notificationsFrom, notificationTarget } from '../../frontend/src/notifications.ts';
import { settingsFrom } from '../../frontend/src/settings.ts';

assert.deepEqual(notificationsFrom(undefined), defaultNotifications);
for (const kind of NOTIFICATION_KINDS) {
  const settings = settingsFrom({ notifications: { enabled: false, [kind]: false } });
  assert.equal(settings.notifications.enabled, false);
  assert.equal(settings.notifications[kind], false);
  const roundTrip = settingsFrom(JSON.parse(JSON.stringify(settings)));
  assert.deepEqual(roundTrip.notifications, settings.notifications);
  for (const locale of ['zh', 'en']) {
    const target = { sessionId: 'session-a', projectRoot: 'E:/中文项目' };
    assert.deepEqual(notificationOf(kind, locale, target, 'Review'), { kind, locale, target, sessionName: 'Review' });
    assert.deepEqual(notificationTarget(JSON.stringify(target)), target);
  }
}
assert.equal(notificationOf('disconnected', 'en').target, null);
assert.equal(notificationTarget(''), null);
assert.throws(() => notificationTarget('{'));
for (const invalid of ['null', '[]', '{}', '{"sessionId":1,"projectRoot":"a"}', '{"sessionId":"","projectRoot":"a"}']) {
  assert.throws(() => notificationTarget(invalid));
}
assert.equal(notificationsFrom({ enabled: 'false', failed: 0 }).enabled, true);
assert.equal(notificationsFrom({ enabled: 'false', failed: 0 }).failed, true);
console.log('桌面通知设置与目标检查通过');
