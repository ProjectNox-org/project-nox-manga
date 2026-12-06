export {
  clearCapturedSinkEmails,
  extractDomain,
  getCapturedSinkEmails,
  getEmailSinkUrl as getBrevoSinkUrl,
  isAutomatedTestRuntime,
  isEmailSinkEnabled as isBrevoSinkEnabled,
  isExampleReservedDomain,
  isFetchMocked,
  isTestOrSyntheticPayload,
  isUnroutableTestDomain,
  recordCapturedSinkEmail,
  type CapturedSinkEmail
} from './email-guard';
