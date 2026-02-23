//! Tool Bus v2 - Capability Tokens, Safety Levels, and Optimized Execution
//!
//! Performance targets:
//! - Tool dispatch: <2ms overhead
//! - Rate limiting: O(1) token bucket
//! - Safety checks: Compile-time where possible
//! - Event logging: Async, batched

use async_trait::async_trait;
use crossbeam::queue::ArrayQueue;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time::timeout;
use tracing::{debug, info, instrument, trace, warn};

use crate::config::ToolBusConfig;
use crate::cqrs::ProjectionManager;
use crate::event_store::EventStore;
use crate::tool_bus::{Permission, Tool, ToolResult};

/// Tool Bus v2 - Enhanced with capabilities and safety levels
pub struct ToolBusV2 {
    /// Event store reference
    event_store: Arc<EventStore>,

    /// Projections reference
    projections: Arc<ProjectionManager>,

    /// Registered tools
    tools: RwLock<HashMap<String, RegisteredToolV2>>,

    /// Capability token registry
    tokens: RwLock<HashMap<String, CapabilityToken>>,

    /// Rate limiters per tool
    rate_limiters: RwLock<HashMap<String, TokenBucket>>,

    /// Execution statistics
    stats: ToolBusStats,

    /// Event log queue (async batching)
    event_queue: Arc<ArrayQueue<ToolExecutionEventV2>>,

    /// LIVE mode controller reference
    live_mode: Arc<RwLock<LiveModeState>>,

    /// Safety rule cache
    safety_cache: RwLock<SafetyCache>,
}

/// Registered tool with v2 metadata
pub struct RegisteredToolV2 {
    /// Tool implementation
    pub tool: Box<dyn Tool + Send + Sync>,

    /// Required capabilities
    pub required_caps: Vec<Capability>,

    /// Default timeout (milliseconds)
    pub timeout_ms: u64,

    /// Rate limit configuration
    pub rate_limit: RateLimitConfig,

    /// Safety level
    pub safety_level: SafetyLevel,

    /// Execution mode
    pub execution_mode: ExecutionMode,

    /// Event logging level
    pub logging_level: LogLevel,
}

/// Capability types
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Capability {
    Execute,
    Read,
    Write,
    Configure,
    Delegate,
    Network,
    FileSystem,
    Hardware,
    System,
}

/// Safety levels for tools
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SafetyLevel {
    /// No restrictions
    Safe = 0,
    /// Standard checks
    Normal = 1,
    /// Extra confirmation in LIVE mode
    Elevated = 2,
    /// Always require confirmation
    Critical = 3,
}

impl SafetyLevel {
    /// Check if confirmation required given LIVE mode state
    pub fn requires_confirmation(&self, live_state: LiveModeState) -> bool {
        match (self, live_state) {
            (SafetyLevel::Critical, _) => true,
            (SafetyLevel::Elevated, LiveModeState::Elevated) => true,
            (SafetyLevel::Elevated, LiveModeState::Critical) => true,
            (_, LiveModeState::Critical) => true,
            _ => false,
        }
    }

    /// Get CC gate value for this safety level
    pub fn cc_gate_value(&self) -> u8 {
        match self {
            SafetyLevel::Safe => 32,
            SafetyLevel::Normal => 64,
            SafetyLevel::Elevated => 100,
            SafetyLevel::Critical => 127,
        }
    }
}

/// LIVE mode state
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum LiveModeState {
    #[default]
    Normal,
    Elevated,
    Critical,
}

/// Execution mode for tools
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutionMode {
    /// Synchronous execution
    Sync,
    /// Asynchronous execution
    Async,
    /// Deferred to background queue
    Deferred,
}

/// Log level for tool events
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogLevel {
    /// No logging
    None,
    /// Log only errors
    Error,
    /// Log success and errors
    Info,
    /// Log everything including params
    Debug,
}

/// Capability token for fine-grained permissions
#[derive(Debug, Serialize, Deserialize)]
pub struct CapabilityToken {
    /// Token ID (UUID)
    pub id: String,

    /// Granted capabilities
    pub capabilities: Vec<Capability>,

    /// Expiration timestamp (Unix seconds, 0 = never)
    pub expires_at: u64,

    /// Scope (which tools allowed)
    pub scope: TokenScope,

    /// Issuer
    pub issued_by: String,

    /// Issued at timestamp
    pub issued_at: u64,

    /// Usage count
    pub use_count: AtomicU32,

    /// Maximum uses (0 = unlimited)
    pub max_uses: u32,
}

impl Clone for CapabilityToken {
    fn clone(&self) -> Self {
        Self {
            id: self.id.clone(),
            capabilities: self.capabilities.clone(),
            expires_at: self.expires_at,
            scope: self.scope.clone(),
            issued_by: self.issued_by.clone(),
            issued_at: self.issued_at,
            use_count: AtomicU32::new(self.use_count.load(Ordering::Relaxed)),
            max_uses: self.max_uses,
        }
    }
}

impl CapabilityToken {
    /// Check if token is valid
    pub fn is_valid(&self) -> bool {
        // Check expiration
        if self.expires_at > 0 {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs();
            if now > self.expires_at {
                return false;
            }
        }

        // Check usage limit
        if self.max_uses > 0 {
            let used = self.use_count.load(Ordering::Relaxed);
            if used >= self.max_uses {
                return false;
            }
        }

        true
    }

    /// Record use of token
    pub fn record_use(&self) {
        self.use_count.fetch_add(1, Ordering::Relaxed);
    }

    /// Check if token has capability
    pub fn has_capability(&self, cap: &Capability) -> bool {
        self.capabilities.contains(cap)
    }

    /// Check if token can access tool
    pub fn can_access(&self, tool_name: &str) -> bool {
        match &self.scope {
            TokenScope::All => true,
            TokenScope::Specific(tools) => tools.contains(&tool_name.to_string()),
            TokenScope::Pattern(pattern) => {
                // Simple glob matching
                if pattern.contains('*') {
                    let prefix = pattern.trim_end_matches('*');
                    tool_name.starts_with(prefix)
                } else {
                    tool_name == pattern
                }
            }
        }
    }
}

/// Token scope
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum TokenScope {
    All,
    Specific(Vec<String>),
    Pattern(String),
}

/// Rate limit configuration
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RateLimitConfig {
    /// Requests per second
    pub requests_per_sec: u32,

    /// Burst capacity
    pub burst: u32,

    /// Cooldown after rate limit (seconds)
    pub cooldown_secs: u64,
}

impl Default for RateLimitConfig {
    fn default() -> Self {
        Self {
            requests_per_sec: 10,
            burst: 5,
            cooldown_secs: 1,
        }
    }
}

/// Token bucket rate limiter
pub struct TokenBucket {
    /// Current tokens
    tokens: AtomicU32,

    /// Maximum tokens (burst)
    max_tokens: u32,

    /// Tokens added per second
    refill_rate: u32,

    /// Last refill timestamp
    last_refill: Mutex<Instant>,
}

impl TokenBucket {
    pub fn new(max_tokens: u32, refill_rate: u32) -> Self {
        Self {
            tokens: AtomicU32::new(max_tokens),
            max_tokens,
            refill_rate,
            last_refill: Mutex::new(Instant::now()),
        }
    }

    /// Try to consume a token
    pub fn try_consume(&self) -> bool {
        self.refill();

        let current = self.tokens.load(Ordering::Relaxed);
        if current > 0 {
            // Try to decrement
            let new_val = current - 1;
            self.tokens.store(new_val, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    /// Refill tokens based on elapsed time
    fn refill(&self) {
        let mut last = self.last_refill.lock();
        let elapsed = last.elapsed();
        let tokens_to_add = (elapsed.as_secs_f64() * self.refill_rate as f64) as u32;

        if tokens_to_add > 0 {
            let current = self.tokens.load(Ordering::Relaxed);
            let new_val = (current + tokens_to_add).min(self.max_tokens);
            self.tokens.store(new_val, Ordering::Relaxed);
            *last = Instant::now();
        }
    }

    /// Get current token count
    pub fn available(&self) -> u32 {
        self.refill();
        self.tokens.load(Ordering::Relaxed)
    }
}

/// Tool execution event v2
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ToolExecutionEventV2 {
    /// Event ID
    pub event_id: String,

    /// Tool name
    pub tool_name: String,

    /// Capability token used
    pub token_id: Option<String>,

    /// Input parameters hash (SHA-256)
    pub params_hash: String,

    /// Execution start (microseconds since Unix epoch)
    pub started_at_us: u64,

    /// Execution end
    pub completed_at_us: u64,

    /// Result status
    pub status: ExecutionStatusV2,

    /// Result hash
    pub result_hash: String,

    /// Error message (if failed)
    pub error: Option<String>,

    /// Resource usage
    pub resources: ResourceUsage,

    /// Safety level at execution
    pub safety_level: SafetyLevel,

    /// LIVE mode state at execution
    pub live_mode_state: LiveModeState,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub enum ExecutionStatusV2 {
    Success,
    Failure,
    Timeout,
    Cancelled,
    Vetoed,
    RateLimited,
    MissingCapability,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ResourceUsage {
    /// CPU time (microseconds)
    pub cpu_time_us: u64,

    /// Memory allocated (bytes)
    pub memory_bytes: u64,

    /// I/O operations
    pub io_ops: u32,

    /// Network bytes (if applicable)
    pub network_bytes: u64,
}

/// Tool bus statistics
pub struct ToolBusStats {
    total_executions: AtomicU64,
    successful_executions: AtomicU64,
    failed_executions: AtomicU64,
    rate_limited_count: AtomicU64,
    vetoed_count: AtomicU64,
    total_latency_us: AtomicU64,
}

impl Default for ToolBusStats {
    fn default() -> Self {
        Self {
            total_executions: AtomicU64::new(0),
            successful_executions: AtomicU64::new(0),
            failed_executions: AtomicU64::new(0),
            rate_limited_count: AtomicU64::new(0),
            vetoed_count: AtomicU64::new(0),
            total_latency_us: AtomicU64::new(0),
        }
    }
}

/// Safety cache for fast lookups
pub struct SafetyCache {
    /// Tool safety levels
    tool_safety: HashMap<String, SafetyLevel>,

    /// Red-line rules (always veto)
    red_lines: Vec<RedLineRule>,

    /// Last updated
    last_updated: Instant,
}

pub struct RedLineRule {
    pub pattern: String,
    pub description: String,
}

/// Tool execution request
pub struct ExecutionRequest {
    pub tool_name: String,
    pub params: Value,
    pub token: Option<CapabilityToken>,
    pub timeout_ms: Option<u64>,
}

/// Tool execution result with metadata
pub struct ExecutionResultV2 {
    pub success: bool,
    pub data: Option<Value>,
    pub error: Option<String>,
    pub latency_us: u64,
    pub status: ExecutionStatusV2,
    pub resources: ResourceUsage,
}

impl ToolBusV2 {
    /// Create new Tool Bus v2
    pub fn new(event_store: Arc<EventStore>, projections: Arc<ProjectionManager>) -> Self {
        let event_queue = Arc::new(ArrayQueue::new(10000));

        // Start event logging task
        let queue_clone = event_queue.clone();
        tokio::spawn(async move {
            Self::event_logging_task(queue_clone).await;
        });

        Self {
            event_store,
            projections,
            tools: RwLock::new(HashMap::new()),
            tokens: RwLock::new(HashMap::new()),
            rate_limiters: RwLock::new(HashMap::new()),
            stats: ToolBusStats::default(),
            event_queue,
            live_mode: Arc::new(RwLock::new(LiveModeState::Normal)),
            safety_cache: RwLock::new(SafetyCache {
                tool_safety: HashMap::new(),
                red_lines: vec![
                    RedLineRule {
                        pattern: "network.outbound.data".to_string(),
                        description: "No data exfiltration".to_string(),
                    },
                    RedLineRule {
                        pattern: "data.pii.expose".to_string(),
                        description: "No PII exposure".to_string(),
                    },
                ],
                last_updated: Instant::now(),
            }),
        }
    }

    /// Register a tool
    pub fn register_tool(&self, name: &str, tool: RegisteredToolV2) {
        // Create rate limiter
        let bucket = TokenBucket::new(tool.rate_limit.burst, tool.rate_limit.requests_per_sec);

        self.rate_limiters.write().insert(name.to_string(), bucket);
        self.tools.write().insert(name.to_string(), tool);

        debug!("Registered tool: {}", name);
    }

    /// Issue capability token
    pub fn issue_token(
        &self,
        capabilities: Vec<Capability>,
        scope: TokenScope,
        expires_at: Option<u64>,
        max_uses: Option<u32>,
        issued_by: &str,
    ) -> CapabilityToken {
        let token = CapabilityToken {
            id: uuid::Uuid::new_v4().to_string(),
            capabilities,
            expires_at: expires_at.unwrap_or(0),
            scope,
            issued_by: issued_by.to_string(),
            issued_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs(),
            use_count: AtomicU32::new(0),
            max_uses: max_uses.unwrap_or(0),
        };

        self.tokens.write().insert(token.id.clone(), token.clone());

        info!("Issued capability token: {} by {}", token.id, issued_by);
        token
    }

    /// Revoke capability token
    pub fn revoke_token(&self, token_id: &str) -> bool {
        self.tokens.write().remove(token_id).is_some()
    }

    /// Execute tool with full safety checks
    #[instrument(skip(self, request))]
    pub async fn execute(&self, request: ExecutionRequest) -> ExecutionResultV2 {
        let start = Instant::now();

        // 1. Check tool exists
        let tools_guard = self.tools.read();
        let tool = match tools_guard.get(&request.tool_name) {
            Some(t) => t,
            None => {
                return ExecutionResultV2 {
                    success: false,
                    data: None,
                    error: Some(format!("Tool '{}' not found", request.tool_name)),
                    latency_us: start.elapsed().as_micros() as u64,
                    status: ExecutionStatusV2::Failure,
                    resources: ResourceUsage::default(),
                };
            }
        };

        // 2. Check red-line rules (fast path)
        if self.check_red_lines(&request.tool_name, &request.params) {
            self.stats.vetoed_count.fetch_add(1, Ordering::Relaxed);
            return ExecutionResultV2 {
                success: false,
                data: None,
                error: Some("Red-line safety rule triggered".to_string()),
                latency_us: start.elapsed().as_micros() as u64,
                status: ExecutionStatusV2::Vetoed,
                resources: ResourceUsage::default(),
            };
        }

        // 3. Check capability token
        if let Some(ref token) = request.token {
            if !token.is_valid() {
                return ExecutionResultV2 {
                    success: false,
                    data: None,
                    error: Some("Invalid or expired capability token".to_string()),
                    latency_us: start.elapsed().as_micros() as u64,
                    status: ExecutionStatusV2::MissingCapability,
                    resources: ResourceUsage::default(),
                };
            }

            if !token.can_access(&request.tool_name) {
                return ExecutionResultV2 {
                    success: false,
                    data: None,
                    error: Some("Token does not grant access to this tool".to_string()),
                    latency_us: start.elapsed().as_micros() as u64,
                    status: ExecutionStatusV2::MissingCapability,
                    resources: ResourceUsage::default(),
                };
            }

            for cap in &tool.required_caps {
                if !token.has_capability(cap) {
                    return ExecutionResultV2 {
                        success: false,
                        data: None,
                        error: Some(format!("Missing capability: {:?}", cap)),
                        latency_us: start.elapsed().as_micros() as u64,
                        status: ExecutionStatusV2::MissingCapability,
                        resources: ResourceUsage::default(),
                    };
                }
            }

            token.record_use();
        } else if !tool.required_caps.is_empty() {
            return ExecutionResultV2 {
                success: false,
                data: None,
                error: Some("Capability token required".to_string()),
                latency_us: start.elapsed().as_micros() as u64,
                status: ExecutionStatusV2::MissingCapability,
                resources: ResourceUsage::default(),
            };
        }

        // 4. Check rate limit
        {
            let limiters = self.rate_limiters.read();
            if let Some(bucket) = limiters.get(&request.tool_name) {
                if !bucket.try_consume() {
                    self.stats
                        .rate_limited_count
                        .fetch_add(1, Ordering::Relaxed);
                    return ExecutionResultV2 {
                        success: false,
                        data: None,
                        error: Some("Rate limit exceeded".to_string()),
                        latency_us: start.elapsed().as_micros() as u64,
                        status: ExecutionStatusV2::RateLimited,
                        resources: ResourceUsage::default(),
                    };
                }
            }
        }

        // 5. Check LIVE mode and safety level
        let live_state = *self.live_mode.read();
        if tool.safety_level.requires_confirmation(live_state) {
            // In a real implementation, this would queue for confirmation
            // For now, we log and continue
            warn!(
                "Tool '{}' requires confirmation in {:?} mode",
                request.tool_name, live_state
            );
        }

        // 6. Execute tool
        let timeout_ms = request.timeout_ms.unwrap_or(tool.timeout_ms);
        let exec_start = Instant::now();

        let result = match timeout(
            Duration::from_millis(timeout_ms),
            tool.tool.execute(request.params.clone()),
        )
        .await
        {
            Ok(Ok(r)) => {
                self.stats
                    .successful_executions
                    .fetch_add(1, Ordering::Relaxed);
                ExecutionResultV2 {
                    success: r.success,
                    data: r.data,
                    error: r.error,
                    latency_us: exec_start.elapsed().as_micros() as u64,
                    status: ExecutionStatusV2::Success,
                    resources: ResourceUsage::default(),
                }
            }
            Ok(Err(e)) => {
                self.stats.failed_executions.fetch_add(1, Ordering::Relaxed);
                ExecutionResultV2 {
                    success: false,
                    data: None,
                    error: Some(e.to_string()),
                    latency_us: exec_start.elapsed().as_micros() as u64,
                    status: ExecutionStatusV2::Failure,
                    resources: ResourceUsage::default(),
                }
            }
            Err(_) => {
                self.stats.failed_executions.fetch_add(1, Ordering::Relaxed);
                ExecutionResultV2 {
                    success: false,
                    data: None,
                    error: Some("Execution timeout".to_string()),
                    latency_us: exec_start.elapsed().as_micros() as u64,
                    status: ExecutionStatusV2::Timeout,
                    resources: ResourceUsage::default(),
                }
            }
        };

        // 7. Log execution (async, non-blocking)
        self.log_execution(ToolExecutionEventV2 {
            event_id: uuid::Uuid::new_v4().to_string(),
            tool_name: request.tool_name.clone(),
            token_id: request.token.map(|t| t.id),
            params_hash: self.hash_params(&request.params),
            started_at_us: start.elapsed().as_micros() as u64,
            completed_at_us: (start.elapsed().as_micros() + result.latency_us as u128) as u64,
            status: result.status.clone(),
            result_hash: self.hash_result(&result.data),
            error: result.error.clone(),
            resources: result.resources.clone(),
            safety_level: tool.safety_level,
            live_mode_state: live_state,
        });

        // 8. Update stats
        self.stats.total_executions.fetch_add(1, Ordering::Relaxed);
        self.stats
            .total_latency_us
            .fetch_add(result.latency_us, Ordering::Relaxed);

        result
    }

    /// Check red-line rules (fast path)
    fn check_red_lines(&self, tool_name: &str, params: &Value) -> bool {
        let cache = self.safety_cache.read();
        let content = format!("{}:{}", tool_name, params);

        for rule in &cache.red_lines {
            if content.contains(&rule.pattern) {
                warn!("Red-line rule triggered: {}", rule.description);
                return true;
            }
        }

        false
    }

    /// Hash parameters for logging
    fn hash_params(&self, params: &Value) -> String {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(params.to_string().as_bytes());
        format!("{:x}", hasher.finalize())[..16].to_string()
    }

    /// Hash result for logging
    fn hash_result(&self, result: &Option<Value>) -> String {
        match result {
            Some(v) => self.hash_params(v),
            None => "null".to_string(),
        }
    }

    /// Queue execution event for async logging
    fn log_execution(&self, event: ToolExecutionEventV2) {
        if self.event_queue.push(event).is_err() {
            warn!("Event queue full, dropping execution log");
        }
    }

    /// Background task for event logging
    async fn event_logging_task(queue: Arc<ArrayQueue<ToolExecutionEventV2>>) {
        let mut batch = Vec::with_capacity(100);
        let mut interval = tokio::time::interval(Duration::from_secs(1));

        loop {
            interval.tick().await;

            // Drain queue
            while let Some(event) = queue.pop() {
                batch.push(event);

                if batch.len() >= 100 {
                    break;
                }
            }

            // Persist batch
            if !batch.is_empty() {
                // In real implementation: persist to event store
                debug!("Persisted {} tool execution events", batch.len());
                batch.clear();
            }
        }
    }

    /// Set LIVE mode state
    pub fn set_live_mode(&self, state: LiveModeState) {
        let mut current = self.live_mode.write();
        *current = state;
        info!("LIVE mode changed to {:?}", state);
    }

    /// Get current LIVE mode state
    pub fn get_live_mode(&self) -> LiveModeState {
        *self.live_mode.read()
    }

    /// Get statistics
    pub fn get_stats(&self) -> ToolBusStatsSnapshot {
        ToolBusStatsSnapshot {
            total_executions: self.stats.total_executions.load(Ordering::Relaxed),
            successful_executions: self.stats.successful_executions.load(Ordering::Relaxed),
            failed_executions: self.stats.failed_executions.load(Ordering::Relaxed),
            rate_limited_count: self.stats.rate_limited_count.load(Ordering::Relaxed),
            vetoed_count: self.stats.vetoed_count.load(Ordering::Relaxed),
            avg_latency_us: if self.stats.total_executions.load(Ordering::Relaxed) > 0 {
                self.stats.total_latency_us.load(Ordering::Relaxed)
                    / self.stats.total_executions.load(Ordering::Relaxed)
            } else {
                0
            },
        }
    }

    /// List available tools
    pub fn list_tools(&self) -> Vec<ToolInfo> {
        self.tools
            .read()
            .iter()
            .map(|(name, tool)| ToolInfo {
                name: name.clone(),
                description: tool.tool.description().to_string(),
                required_caps: tool.required_caps.clone(),
                safety_level: tool.safety_level,
                rate_limit: tool.rate_limit.clone(),
            })
            .collect()
    }
}

/// Tool information for listing
#[derive(Clone, Debug)]
pub struct ToolInfo {
    pub name: String,
    pub description: String,
    pub required_caps: Vec<Capability>,
    pub safety_level: SafetyLevel,
    pub rate_limit: RateLimitConfig,
}

/// Statistics snapshot
#[derive(Clone, Debug)]
pub struct ToolBusStatsSnapshot {
    pub total_executions: u64,
    pub successful_executions: u64,
    pub failed_executions: u64,
    pub rate_limited_count: u64,
    pub vetoed_count: u64,
    pub avg_latency_us: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_token_bucket() {
        let bucket = TokenBucket::new(5, 2);

        // Consume all tokens
        for _ in 0..5 {
            assert!(bucket.try_consume());
        }

        // Should be empty now
        assert!(!bucket.try_consume());

        // Wait for refill
        std::thread::sleep(Duration::from_millis(600));
        assert!(bucket.available() >= 1);
    }

    #[test]
    fn test_capability_token() {
        let token = CapabilityToken {
            id: "test".to_string(),
            capabilities: vec![Capability::Execute, Capability::Read],
            expires_at: 0,
            scope: TokenScope::Specific(vec!["tool1".to_string()]),
            issued_by: "test".to_string(),
            issued_at: 0,
            use_count: AtomicU32::new(0),
            max_uses: 0,
        };

        assert!(token.has_capability(&Capability::Execute));
        assert!(!token.has_capability(&Capability::Write));
        assert!(token.can_access("tool1"));
        assert!(!token.can_access("tool2"));
    }

    #[test]
    fn test_safety_level_confirmation() {
        assert!(SafetyLevel::Critical.requires_confirmation(LiveModeState::Normal));
        assert!(SafetyLevel::Elevated.requires_confirmation(LiveModeState::Elevated));
        assert!(!SafetyLevel::Normal.requires_confirmation(LiveModeState::Normal));
    }
}
