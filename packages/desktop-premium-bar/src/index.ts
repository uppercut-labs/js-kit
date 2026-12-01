export {
  PREMIUM_BAR,
  formatGateResult,
  fromLegacyReport,
  judgePalette,
  judgePremiumBar,
  judgeTyping,
  type GateCheck,
  type GateResult,
  type LegacyQaReport,
  type PaletteMeasurement,
  type PremiumBarInput,
  type PremiumBarThresholds,
  type TypingMeasurement,
} from './premiumBar.js';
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
} from './installedCheck.js';
export { main as premiumGateMain } from './cli.js';
