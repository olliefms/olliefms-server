// Settings a domain store reads when it raises a notification, set from the
// config when the app is built (src/app.ts). Stores take no config of their
// own, so this is where they find it.
export const notificationTunables = {
  // RUNNING_LATE_NOTIFY_MINUTES.
  runningLateMinutes: 30,
};
