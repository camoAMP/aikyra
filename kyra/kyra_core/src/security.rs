//! Security & Privacy Module
//!
//! - TTL policy enforcement
//! - Data minimization
//! - Red-line safety rules
//! - Velocity 1.0 hard guardrails

use serde::{Deserialize, Serialize};
use tracing::{debug, info, warn};

/// Security policy
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecurityPolicy {
    /// Data retention policy
    pub retention: RetentionPolicy,
    /// Access controls
    pub access_control: AccessControlPolicy,
    /// Safety red lines
    pub red_lines: Vec<RedLine>,
    /// Privacy settings
    pub privacy: PrivacySettings,
}

/// Data retention policy
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetentionPolicy {
    /// Default TTL for events
    pub default_ttl_secs: u64,
    /// Maximum retention period
    pub max_retention_secs: u64,
    /// Auto-cleanup enabled
    pub auto_cleanup: bool,
    /// Cleanup interval
    pub cleanup_interval_secs: u64,
}

/// Access control policy
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessControlPolicy {
    /// Require authentication
    pub require_auth: bool,
    /// Permission levels
    pub permission_levels: Vec<PermissionLevel>,
}

/// Permission level
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionLevel {
    /// Level name
    pub name: String,
    /// Allowed operations
    pub allowed_ops: Vec<String>,
    /// Velocity threshold
    pub min_velocity: u8,
}

/// Red-line safety rule (absolute prohibitions)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RedLine {
    /// Rule name
    pub name: String,
    /// Description
    pub description: String,
    /// Condition to check
    pub condition: String,
    /// Violation action
    pub violation_action: ViolationAction,
}

/// Violation action
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViolationAction {
    /// Immediate veto
    Veto,
    /// Alert administrators
    Alert,
    /// Log for audit
    Audit,
    /// Require multi-factor confirmation
    RequireMfa,
}

/// Privacy settings
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrivacySettings {
    /// PII detection enabled
    pub pii_detection: bool,
    /// Auto-redact PII
    pub auto_redact: bool,
    /// Anonymization salt
    pub anonymization_salt: String,
    /// Allow data export
    pub allow_export: bool,
}

impl Default for SecurityPolicy {
    fn default() -> Self {
        Self {
            retention: RetentionPolicy {
                default_ttl_secs: 86400,     // 24 hours
                max_retention_secs: 2592000, // 30 days
                auto_cleanup: true,
                cleanup_interval_secs: 3600, // 1 hour
            },
            access_control: AccessControlPolicy {
                require_auth: false, // Local-first, no auth needed
                permission_levels: vec![
                    PermissionLevel {
                        name: "user".to_string(),
                        allowed_ops: vec!["query".to_string(), "action".to_string()],
                        min_velocity: 0,
                    },
                    PermissionLevel {
                        name: "admin".to_string(),
                        allowed_ops: vec!["*".to_string()],
                        min_velocity: 0,
                    },
                ],
            },
            red_lines: vec![
                RedLine {
                    name: "no_remote_data_transmission".to_string(),
                    description: "Never transmit data to remote servers".to_string(),
                    condition: "network.outbound.data".to_string(),
                    violation_action: ViolationAction::Veto,
                },
                RedLine {
                    name: "no_pii_exposure".to_string(),
                    description: "Never expose personally identifiable information".to_string(),
                    condition: "data.pii.expose".to_string(),
                    violation_action: ViolationAction::Veto,
                },
                RedLine {
                    name: "no_system_compromise".to_string(),
                    description: "Never compromise system integrity".to_string(),
                    condition: "system.integrity.violate".to_string(),
                    violation_action: ViolationAction::Veto,
                },
            ],
            privacy: PrivacySettings {
                pii_detection: true,
                auto_redact: true,
                anonymization_salt: uuid::Uuid::new_v4().to_string(),
                allow_export: true,
            },
        }
    }
}

/// PII detector
pub struct PiiDetector;

impl PiiDetector {
    /// Detect PII in text
    pub fn detect(text: &str) -> Vec<PiiFinding> {
        let mut findings = vec![];

        // Simple regex-based detection (no ML)
        // Email addresses
        let email_regex =
            regex::Regex::new(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}").unwrap();
        for mat in email_regex.find_iter(text) {
            findings.push(PiiFinding {
                pii_type: PiiType::Email,
                position: (mat.start(), mat.end()),
                confidence: 1.0,
            });
        }

        // Phone numbers (simple pattern)
        let phone_regex = regex::Regex::new(r"\b\d{3}[-.]?\d{3}[-.]?\d{4}\b").unwrap();
        for mat in phone_regex.find_iter(text) {
            findings.push(PiiFinding {
                pii_type: PiiType::Phone,
                position: (mat.start(), mat.end()),
                confidence: 0.9,
            });
        }

        // Credit card numbers (simple Luhn check would be added in production)
        let cc_regex = regex::Regex::new(r"\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b").unwrap();
        for mat in cc_regex.find_iter(text) {
            findings.push(PiiFinding {
                pii_type: PiiType::CreditCard,
                position: (mat.start(), mat.end()),
                confidence: 0.8,
            });
        }

        findings
    }

    /// Redact PII from text
    pub fn redact(text: &str) -> String {
        let findings = Self::detect(text);
        let mut result = text.to_string();

        // Sort by position descending to avoid offset issues
        let mut sorted_findings = findings.clone();
        sorted_findings.sort_by(|a, b| b.position.0.cmp(&a.position.0));

        for finding in sorted_findings {
            let replacement = match finding.pii_type {
                PiiType::Email => "[EMAIL_REDACTED]",
                PiiType::Phone => "[PHONE_REDACTED]",
                PiiType::CreditCard => "[CC_REDACTED]",
                PiiType::Ssn => "[SSN_REDACTED]",
                PiiType::Name => "[NAME_REDACTED]",
                PiiType::Address => "[ADDRESS_REDACTED]",
                PiiType::Other => "[PII_REDACTED]",
            };

            result.replace_range(finding.position.0..finding.position.1, replacement);
        }

        result
    }
}

/// PII finding
#[derive(Debug, Clone)]
pub struct PiiFinding {
    /// Type of PII
    pub pii_type: PiiType,
    /// Position in text
    pub position: (usize, usize),
    /// Detection confidence
    pub confidence: f32,
}

/// PII types
#[derive(Debug, Clone, Copy)]
pub enum PiiType {
    Email,
    Phone,
    CreditCard,
    Ssn,
    Name,
    Address,
    Other,
}

/// Security audit log entry
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    /// Entry ID
    pub id: String,
    /// Timestamp
    pub timestamp: String,
    /// Event type
    pub event_type: AuditEventType,
    /// Actor
    pub actor: String,
    /// Action
    pub action: String,
    /// Result
    pub result: AuditResult,
    /// Details
    pub details: Option<serde_json::Value>,
}

/// Audit event types
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditEventType {
    Access,
    Modification,
    Deletion,
    Export,
    Security,
    System,
}

/// Audit result
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditResult {
    Success,
    Failure,
    Denied,
    Warning,
}

/// Security manager
pub struct SecurityManager {
    policy: SecurityPolicy,
}

impl SecurityManager {
    /// Create new security manager
    pub fn new(policy: SecurityPolicy) -> Self {
        Self { policy }
    }

    /// Check if action violates red lines
    pub fn check_red_lines(&self, action: &str, params: &serde_json::Value) -> Vec<&RedLine> {
        self.policy
            .red_lines
            .iter()
            .filter(|rl| action.contains(&rl.condition) || self.params_match(params, &rl.condition))
            .collect()
    }

    /// Check if params match condition
    fn params_match(&self, params: &serde_json::Value, condition: &str) -> bool {
        // Simple condition matching
        params.to_string().contains(condition)
    }

    /// Get policy
    pub fn policy(&self) -> &SecurityPolicy {
        &self.policy
    }

    /// Update policy
    pub fn update_policy(&mut self, policy: SecurityPolicy) {
        self.policy = policy;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pii_detection() {
        let text = "Contact me at john@example.com or call 555-123-4567";
        let findings = PiiDetector::detect(text);

        assert_eq!(findings.len(), 2);
        assert!(matches!(findings[0].pii_type, PiiType::Email));
        assert!(matches!(findings[1].pii_type, PiiType::Phone));
    }

    #[test]
    fn test_pii_redaction() {
        let text = "Email: john@example.com, Phone: 555-123-4567";
        let redacted = PiiDetector::redact(text);

        assert!(!redacted.contains("john@example.com"));
        assert!(!redacted.contains("555-123-4567"));
        assert!(redacted.contains("[EMAIL_REDACTED]"));
        assert!(redacted.contains("[PHONE_REDACTED]"));
    }

    #[test]
    fn test_red_line_check() {
        let policy = SecurityPolicy::default();
        let manager = SecurityManager::new(policy);

        let violations = manager.check_red_lines("network.outbound.data", &serde_json::json!({}));
        assert!(!violations.is_empty());
        assert_eq!(violations[0].name, "no_remote_data_transmission");
    }
}
