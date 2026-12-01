// The installed-app check is public: the script and its Node wrapper live in
// @uppercut-labs/desktop-installed-check. They are re-exported here so code that imports them from this
// package keeps working. The premium-bar thresholds live in premiumBar.ts.
export {
  INSTALLED_CHECK_STEPS,
  installedCheckEnvironment,
  installedCheckScript,
  parseInstalledCheckOutput,
  runInstalledCheck,
  type InstalledCheckMemory,
  type InstalledCheckOptions,
  type InstalledCheckReport,
  type InstalledCheckRun,
  type InstalledCheckStep,
} from '@uppercut-labs/desktop-installed-check';
