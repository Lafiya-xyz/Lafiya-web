// Generated from compliance/retention.yaml by scripts/retention-policy.mjs.
// Do not edit by hand; run `npm run retention:generate`.

export interface RetentionPurgeRule {
  table: string;
  keyColumn: string;
  ageColumn: string;
  retainDays: number;
}

export const RETENTION_PURGE_RULES: readonly RetentionPurgeRule[] = [
  {
    "table": "public.emergency_contact_notification_events",
    "keyColumn": "user_id",
    "ageColumn": "sent_at",
    "retainDays": 90
  }
];

export const RETENTION_CATEGORIES: Readonly<Record<string, string>> = {
  "account": "Account and profile details",
  "clinical": "Health records and clinical annotations",
  "emergency": "Emergency card and access records",
  "notifications": "Notifications and contact messages",
  "verification": "CHW verification and fraud-prevention records",
  "guardianship": "Dependant and guardian relationships",
  "payments": "Payout and payment reconciliation records",
  "chain": "Blockchain indexing and attestation state",
  "partner": "Partner integration records",
  "operations": "Operational, security and rate-limit records",
  "audit": "Audit and accountability logs",
  "legal": "Legal hold register"
};

export const RETENTION_PERIODS: readonly { retain: string; description: string; categories: readonly string[] }[] = [
  {
    "retain": "P1D",
    "description": "For 1 day",
    "categories": [
      "Operational, security and rate-limit records",
      "Partner integration records"
    ]
  },
  {
    "retain": "P30D",
    "description": "For 30 days",
    "categories": [
      "Account and profile details",
      "Operational, security and rate-limit records"
    ]
  },
  {
    "retain": "P90D",
    "description": "For 90 days",
    "categories": [
      "CHW verification and fraud-prevention records",
      "Emergency card and access records",
      "Notifications and contact messages",
      "Operational, security and rate-limit records",
      "Partner integration records"
    ]
  },
  {
    "retain": "P365D",
    "description": "For 365 days",
    "categories": [
      "Audit and accountability logs"
    ]
  },
  {
    "retain": "until_account_deleted",
    "description": "Until you delete your account",
    "categories": [
      "Account and profile details",
      "CHW verification and fraud-prevention records",
      "Dependant and guardian relationships",
      "Emergency card and access records",
      "Health records and clinical annotations",
      "Notifications and contact messages",
      "Operational, security and rate-limit records"
    ]
  },
  {
    "retain": "forever",
    "description": "Kept long-term for financial, audit and safety record-keeping",
    "categories": [
      "Account and profile details",
      "Audit and accountability logs",
      "Blockchain indexing and attestation state",
      "CHW verification and fraud-prevention records",
      "Legal hold register",
      "Notifications and contact messages",
      "Operational, security and rate-limit records",
      "Partner integration records",
      "Payout and payment reconciliation records"
    ]
  }
];
