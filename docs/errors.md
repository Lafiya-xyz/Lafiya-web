# Domain error codes

<!-- Generated from lib/errors/catalog.ts by `npm run errors:docs`. Do not edit by hand. -->

Each domain error has a stable `code`. Telemetry groups by it, HTTP responses
use `httpStatus`, and UI copy is looked up by `messageKey`. Messages are not
part of the contract and must not be branched on.

| Code | HTTP status | Message key | Retryable | Log level |
| --- | --- | --- | --- | --- |
| `INTERNAL_ERROR` | 500 | `errors.internal` | no | error |
| `INVALID_CAPABILITY` | 400 | `errors.emergency.invalid_capability` | no | warn |
| `INVALID_CARD_PIN` | 400 | `errors.emergency.invalid_card_pin` | no | warn |
| `CARD_PIN_GATE_UNAVAILABLE` | 503 | `errors.emergency.card_pin_gate_unavailable` | yes | error |
| `OTP_SEND_FAILED` | 502 | `errors.account.otp_send_failed` | yes | error |
| `BLOCKING_KEYS_UNAVAILABLE` | 503 | `errors.account.blocking_keys_unavailable` | yes | error |
| `DUPLICATE_CHECK_UNAVAILABLE` | 503 | `errors.account.duplicate_check_unavailable` | yes | error |
| `ACCOUNT_KEY_LOOKUP_FAILED` | 500 | `errors.account.delete_failed` | yes | error |
| `ACCOUNT_KEY_DESTROY_FAILED` | 500 | `errors.account.delete_failed` | yes | error |
| `ACCOUNT_SHRED_AUDIT_FAILED` | 500 | `errors.account.delete_failed` | yes | error |
| `ACCOUNT_CAPABILITY_LIST_FAILED` | 500 | `errors.account.delete_failed` | yes | error |
| `ACCOUNT_CAPABILITY_REVOKE_FAILED` | 500 | `errors.account.delete_failed` | yes | error |
| `ACCOUNT_AVATAR_LIST_FAILED` | 500 | `errors.account.delete_failed` | yes | error |
| `ACCOUNT_AVATAR_REMOVE_FAILED` | 500 | `errors.account.delete_failed` | yes | error |
| `ACCOUNT_AUTH_DELETE_FAILED` | 500 | `errors.account.delete_failed` | yes | error |
| `SMS_ROUTING_INVALID` | 500 | `errors.notifications.sms_routing_invalid` | no | error |
| `SMS_ROUTE_NOT_FOUND` | 500 | `errors.notifications.sms_route_not_found` | no | error |
| `NOTIFICATION_PHI_FIELD_BLOCKED` | 500 | `errors.notifications.phi_field_blocked` | no | error |
| `NOTIFICATION_TEMPLATE_UNKNOWN` | 500 | `errors.notifications.template_unknown` | no | error |
| `NOTIFICATION_TEMPLATE_LOCALE_MISSING` | 500 | `errors.notifications.template_locale_missing` | no | error |
| `SECURITY_EVENT_UNKNOWN` | 500 | `errors.notifications.security_event_unknown` | no | error |
