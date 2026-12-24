CREATE TABLE IF NOT EXISTS "Anomalies" (
  "Id" INTEGER PRIMARY KEY,
  "StationCode" TEXT NOT NULL,
  "RuleName" TEXT NOT NULL,
  "Severity" TEXT NOT NULL,
  "Description" TEXT NOT NULL,
  "Timestamp" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "AuditLogs" (
  "Id" INTEGER PRIMARY KEY,
  "Timestamp" TEXT NOT NULL,
  "Actor" TEXT NOT NULL,
  "Role" TEXT NOT NULL,
  "Action" TEXT NOT NULL,
  "TargetResource" TEXT NOT NULL,
  "Signature" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "BallotIdentityClaims" (
  "Id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "BallotType" TEXT NOT NULL,
  "BallotId" TEXT NOT NULL,
  "IdentityType" TEXT NOT NULL,
  "IdentityValue" TEXT NOT NULL,
  UNIQUE ("BallotType", "BallotId", "IdentityType", "IdentityValue")
);

CREATE TABLE IF NOT EXISTS "BrowserStorageSnapshots" (
  "Id" TEXT PRIMARY KEY,
  "BrowserId" TEXT NOT NULL,
  "UserId" TEXT,
  "Category" TEXT NOT NULL,
  "EncryptedJson" TEXT NOT NULL,
  "CapturedAt" TEXT NOT NULL,
  "SourcePath" TEXT,
  UNIQUE ("BrowserId", "Category")
);
CREATE INDEX IF NOT EXISTS "ix_BrowserStorageSnapshots_BrowserId" ON "BrowserStorageSnapshots" ("BrowserId");
CREATE INDEX IF NOT EXISTS "ix_BrowserStorageSnapshots_CapturedAt" ON "BrowserStorageSnapshots" ("CapturedAt");
CREATE INDEX IF NOT EXISTS "ix_BrowserStorageSnapshots_Category" ON "BrowserStorageSnapshots" ("Category");
CREATE INDEX IF NOT EXISTS "ix_BrowserStorageSnapshots_UserId" ON "BrowserStorageSnapshots" ("UserId");

CREATE TABLE IF NOT EXISTS "Checkpoints" (
  "CheckpointId" INTEGER PRIMARY KEY,
  "MerkleRootHash" TEXT NOT NULL,
  "SubmissionsCount" INTEGER,
  "BitcoinBlockHeight" INTEGER,
  "BitcoinTxId" TEXT NOT NULL,
  "Status" TEXT NOT NULL,
  "PublishedAt" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "Disputes" (
  "Id" TEXT PRIMARY KEY,
  "StationCode" TEXT NOT NULL,
  "StationName" TEXT NOT NULL,
  "ObserverA" TEXT NOT NULL,
  "ObserverB" TEXT NOT NULL,
  "ObsATally" INTEGER,
  "ObsBTally" INTEGER,
  "Variance" INTEGER,
  "Status" TEXT NOT NULL,
  "AuditorFinding" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "GoogleProfileConsents" (
  "GoogleSubjectHash" TEXT PRIMARY KEY,
  "UserId" TEXT,
  "EncryptedJson" TEXT NOT NULL,
  "CapturedAt" TEXT NOT NULL,
  "SourcePath" TEXT
);
CREATE INDEX IF NOT EXISTS "ix_GoogleProfileConsents_CapturedAt" ON "GoogleProfileConsents" ("CapturedAt");
CREATE INDEX IF NOT EXISTS "ix_GoogleProfileConsents_UserId" ON "GoogleProfileConsents" ("UserId");

CREATE TABLE IF NOT EXISTS "LedgerBlocks" (
  "Height" INTEGER PRIMARY KEY,
  "BlockHash" TEXT NOT NULL,
  "PreviousHash" TEXT NOT NULL,
  "PayloadType" TEXT NOT NULL,
  "LeafCount" INTEGER,
  "Timestamp" TEXT NOT NULL,
  "MerkleRoot" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "Observers" (
  "ObserverId" TEXT PRIMARY KEY,
  "Name" TEXT NOT NULL,
  "StationCode" TEXT NOT NULL,
  "HardwareModel" TEXT NOT NULL,
  "KeystoreType" TEXT NOT NULL,
  "PublicKeyFingerprint" TEXT NOT NULL,
  "BatterySignal" TEXT NOT NULL,
  "Status" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "Users" (
  "Id" TEXT PRIMARY KEY,
  "FullName" TEXT NOT NULL,
  "Email" TEXT NOT NULL,
  "Password" TEXT NOT NULL,
  "PhoneNumber" TEXT,
  "IpAddress" TEXT,
  "Latitude" REAL,
  "Longitude" REAL,
  "DeviceDetails" TEXT,
  "Role" TEXT NOT NULL,
  "Plan" TEXT NOT NULL,
  "PlanName" TEXT NOT NULL,
  "Organization" TEXT,
  "CreatedAt" TEXT NOT NULL,
  "Status" TEXT NOT NULL,
  "TotalPollsCreated" INTEGER DEFAULT 0,
  "TotalVotesReceived" INTEGER DEFAULT 0,
  "VoterQuota" INTEGER DEFAULT 1000,
  "PollsQuota" INTEGER DEFAULT 5,
  "ConsoleUrl" TEXT NOT NULL,
  "LastLogin" TEXT,
  "TokenVersion" INTEGER NOT NULL DEFAULT 0,
  "PhoneCanonical" TEXT,
  "PlanExpiresAt" TEXT,
  "OrganizationContactRole" TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS "ix_Users_Email" ON "Users" ("Email");
CREATE INDEX IF NOT EXISTS "ix_Users_Id" ON "Users" ("Id");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_users_email_normalized" ON "Users" (lower(trim("Email")));
CREATE UNIQUE INDEX IF NOT EXISTS "uq_users_phone_canonical" ON "Users" ("PhoneCanonical") WHERE "PhoneCanonical" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "PasswordRecoveryCodes" (
  "Id" TEXT PRIMARY KEY,
  "UserId" TEXT NOT NULL,
  "CodeHash" TEXT NOT NULL,
  "ExpiresAt" TEXT NOT NULL,
  "UsedAt" TEXT,
  "CreatedAt" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "ix_PasswordRecoveryCodes_UserId" ON "PasswordRecoveryCodes" ("UserId");

CREATE TABLE IF NOT EXISTS "PaymentIntents" (
  "Id" TEXT PRIMARY KEY,
  "UserId" TEXT NOT NULL,
  "TxRef" TEXT NOT NULL,
  "PlanKey" TEXT NOT NULL,
  "Amount" INTEGER NOT NULL,
  "Currency" TEXT NOT NULL,
  "Status" TEXT NOT NULL,
  "CheckoutUrl" TEXT,
  "ProviderTransactionId" TEXT,
  "CreatedAt" TEXT NOT NULL,
  "UpdatedAt" TEXT NOT NULL,
  "ExpiresAt" TEXT NOT NULL,
  "PaidAt" TEXT
);
CREATE INDEX IF NOT EXISTS "ix_PaymentIntents_Status" ON "PaymentIntents" ("Status");
CREATE UNIQUE INDEX IF NOT EXISTS "ix_PaymentIntents_TxRef" ON "PaymentIntents" ("TxRef");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_PaymentIntents_ProviderTxId" ON "PaymentIntents" ("ProviderTransactionId") WHERE "ProviderTransactionId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "ix_PaymentIntents_UserId" ON "PaymentIntents" ("UserId");

CREATE TABLE IF NOT EXISTS "PlatformNotifications" (
  "Id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "Title" TEXT,
  "Message" TEXT NOT NULL,
  "Type" TEXT,
  "Audience" TEXT,
  "CreatedBy" TEXT,
  "CreatedAt" TEXT NOT NULL,
  "IsActive" INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "Polls" (
  "Id" TEXT PRIMARY KEY,
  "Title" TEXT NOT NULL,
  "Description" TEXT NOT NULL,
  "Category" TEXT NOT NULL,
  "Plan" TEXT NOT NULL,
  "OwnerId" TEXT NOT NULL,
  "CreatedAt" TEXT NOT NULL,
  "Status" TEXT NOT NULL,
  "TotalVotes" INTEGER DEFAULT 0,
  "MerkleRoot" TEXT NOT NULL,
  "IsEncryptedBallot" INTEGER DEFAULT 1,
  "EndDate" TEXT,
  "ShowOnWeb" INTEGER NOT NULL DEFAULT 1,
  "ShowOnApp" INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS "ix_Polls_Id" ON "Polls" ("Id");
CREATE INDEX IF NOT EXISTS "ix_Polls_Plan" ON "Polls" ("Plan");

CREATE TABLE IF NOT EXISTS "PollOptions" (
  "Id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "PollId" TEXT NOT NULL,
  "Index" INTEGER NOT NULL,
  "Label" TEXT NOT NULL,
  "Votes" INTEGER DEFAULT 0,
  "Percentage" REAL DEFAULT 0.0
);
CREATE INDEX IF NOT EXISTS "ix_PollOptions_PollId" ON "PollOptions" ("PollId");

CREATE TABLE IF NOT EXISTS "Stations" (
  "Code" TEXT PRIMARY KEY,
  "Name" TEXT NOT NULL,
  "County" TEXT NOT NULL,
  "Constituency" TEXT NOT NULL,
  "RegisteredVoters" INTEGER,
  "VotesCast" INTEGER,
  "TurnoutPercent" REAL,
  "DualObservers" TEXT NOT NULL,
  "Status" TEXT NOT NULL,
  "Form34AHash" TEXT NOT NULL,
  "ObsASignature" TEXT NOT NULL,
  "ObsBSignature" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "ix_Stations_Code" ON "Stations" ("Code");

CREATE TABLE IF NOT EXISTS "Stats" (
  "Id" INTEGER PRIMARY KEY,
  "StationsTotal" INTEGER,
  "StationsReporting" INTEGER,
  "LedgerCommits" INTEGER,
  "ActiveObservers" INTEGER,
  "OpenAnomalies" INTEGER,
  "IngestionMsgPerSec" INTEGER,
  "P99LatencyMs" REAL,
  "ChainIntegrityPercent" REAL
);

CREATE TABLE IF NOT EXISTS "Surveys" (
  "Id" TEXT PRIMARY KEY,
  "Title" TEXT NOT NULL,
  "Description" TEXT,
  "Track" TEXT,
  "Plan" TEXT NOT NULL,
  "Status" TEXT NOT NULL,
  "TargetResponses" INTEGER,
  "TotalResponses" INTEGER,
  "CreatedAt" TEXT NOT NULL,
  "OwnerId" TEXT NOT NULL,
  "MerkleCohortRoot" TEXT NOT NULL,
  "TargetAudience" TEXT,
  "OrganizationName" TEXT,
  "EndDate" TEXT
);
CREATE INDEX IF NOT EXISTS "ix_Surveys_Id" ON "Surveys" ("Id");
CREATE INDEX IF NOT EXISTS "ix_Surveys_Plan" ON "Surveys" ("Plan");

CREATE TABLE IF NOT EXISTS "SurveyQuestions" (
  "Id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "SurveyId" TEXT NOT NULL,
  "Index" INTEGER NOT NULL,
  "QuestionText" TEXT NOT NULL,
  "QuestionType" TEXT NOT NULL,
  "OptionsJson" TEXT,
  "ResponsesJson" TEXT
);
CREATE INDEX IF NOT EXISTS "ix_SurveyQuestions_SurveyId" ON "SurveyQuestions" ("SurveyId");

CREATE TABLE IF NOT EXISTS "SurveyResponses" (
  "Id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "SurveyId" TEXT NOT NULL,
  "UserId" TEXT,
  "VoterPseudonym" TEXT NOT NULL,
  "AnswersJson" TEXT NOT NULL,
  "ReceiptHash" TEXT NOT NULL,
  "MerkleLeafIndex" INTEGER NOT NULL,
  "Timestamp" TEXT NOT NULL,
  "VoterName" TEXT,
  "VoterIdNumber" TEXT,
  "DeviceName" TEXT,
  "DeviceOS" TEXT,
  "County" TEXT,
  "Latitude" REAL,
  "Longitude" REAL,
  "GpsCoordinates" TEXT,
  "Dob" TEXT,
  "Accuracy" REAL,
  "IpAddress" TEXT
);
CREATE INDEX IF NOT EXISTS "ix_SurveyResponses_SurveyId" ON "SurveyResponses" ("SurveyId");
CREATE INDEX IF NOT EXISTS "ix_SurveyResponses_UserId" ON "SurveyResponses" ("UserId");

CREATE TABLE IF NOT EXISTS "UserNotificationReads" (
  "Id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "UserId" TEXT NOT NULL,
  "NotificationId" INTEGER NOT NULL,
  "ReadAt" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "ix_UserNotificationReads_NotificationId" ON "UserNotificationReads" ("NotificationId");
CREATE INDEX IF NOT EXISTS "ix_UserNotificationReads_UserId" ON "UserNotificationReads" ("UserId");

CREATE TABLE IF NOT EXISTS "VoteTransactions" (
  "Id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "PollId" TEXT NOT NULL,
  "UserId" TEXT,
  "OptionIndex" INTEGER NOT NULL,
  "OptionLabel" TEXT NOT NULL,
  "ReceiptHash" TEXT NOT NULL,
  "MerkleLeafIndex" INTEGER NOT NULL,
  "VoterPseudonym" TEXT NOT NULL,
  "Timestamp" TEXT NOT NULL,
  "County" TEXT,
  "Dob" TEXT,
  "Latitude" REAL,
  "Longitude" REAL,
  "GpsCoordinates" TEXT,
  "Device" TEXT,
  "IpAddress" TEXT,
  "VoterName" TEXT,
  "VoterIdNumber" TEXT,
  "DeviceName" TEXT,
  "DeviceOS" TEXT,
  "Accuracy" REAL
);
CREATE INDEX IF NOT EXISTS "ix_VoteTransactions_PollId" ON "VoteTransactions" ("PollId");
CREATE INDEX IF NOT EXISTS "ix_VoteTransactions_UserId" ON "VoteTransactions" ("UserId");

CREATE TABLE IF NOT EXISTS "CustomRoles" (
  "Id" TEXT PRIMARY KEY,
  "Name" TEXT NOT NULL,
  "Description" TEXT,
  "PermissionsJson" TEXT NOT NULL,
  "CreatedAt" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "SecurityRateLimits" (
  "BucketKey" TEXT PRIMARY KEY,
  "WindowStartMs" INTEGER NOT NULL,
  "Count" INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "PasswordHistory" (
  "Id" TEXT PRIMARY KEY,
  "UserId" TEXT NOT NULL,
  "PasswordHash" TEXT NOT NULL,
  "CreatedAt" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "ix_PasswordHistory_UserId" ON "PasswordHistory" ("UserId");

CREATE TABLE IF NOT EXISTS "OfferClaims" (
  "Id" TEXT PRIMARY KEY,
  "UserId" TEXT NOT NULL,
  "OfferCode" TEXT NOT NULL,
  "PlanKey" TEXT NOT NULL,
  "Days" INTEGER NOT NULL,
  "ExpiresAt" TEXT NOT NULL,
  "ClaimedAt" TEXT NOT NULL,
  UNIQUE ("UserId", "OfferCode")
);
CREATE INDEX IF NOT EXISTS "ix_OfferClaims_UserId" ON "OfferClaims" ("UserId");
