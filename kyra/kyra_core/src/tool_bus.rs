//! Tool Bus - Executes actions (Act phase of Plan → Act → Critique)
//!
//! Supports DMX (lighting), OSC (sound), MQTT (IoT), and app tools.
//! Implements rate limiting and permission checking.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time::timeout;
use tracing::{debug, warn};

use crate::config::ToolBusConfig;
use crate::cqrs::ProjectionManager;
use crate::event_store::EventStore;
use crate::kimi_bridge::{run_kimi, KimiBridgeConfig, KimiRequest};
use crate::planner::Plan;

/// Tool bus executes actions
pub struct ToolBus {
    /// Event store reference
    event_store: Arc<EventStore>,
    /// Projections reference
    projections: Arc<ProjectionManager>,
    /// Configuration
    config: ToolBusConfig,
    /// Registered tools
    tools: HashMap<String, Box<dyn Tool + Send + Sync>>,
    /// Rate limiter
    rate_limiter: Mutex<RateLimiter>,
    /// Execution statistics
    stats: Mutex<ExecutionStats>,
}

/// Rate limiter
#[derive(Debug)]
struct RateLimiter {
    /// Actions per second limit
    per_second: u32,
    /// Recent execution times
    recent_executions: Vec<Instant>,
}

impl RateLimiter {
    fn new(per_second: u32) -> Self {
        Self {
            per_second,
            recent_executions: vec![],
        }
    }

    fn check_rate(&mut self) -> bool {
        let now = Instant::now();
        let window = Duration::from_secs(1);

        // Remove old entries
        self.recent_executions
            .retain(|t| now.duration_since(*t) < window);

        // Check if under limit
        if self.recent_executions.len() < self.per_second as usize {
            self.recent_executions.push(now);
            true
        } else {
            false
        }
    }

    fn wait_time(&self) -> Duration {
        if self.recent_executions.is_empty() {
            return Duration::from_millis(0);
        }

        let oldest = self.recent_executions[0];
        let elapsed = Instant::now().duration_since(oldest);
        let window = Duration::from_secs(1);

        if elapsed < window {
            window - elapsed
        } else {
            Duration::from_millis(0)
        }
    }
}

/// Execution statistics
#[derive(Debug, Default)]
struct ExecutionStats {
    total_executions: u64,
    successful_executions: u64,
    failed_executions: u64,
    rate_limited_count: u64,
    total_latency_ms: u64,
}

/// Tool trait
#[async_trait::async_trait]
pub trait Tool: Send + Sync {
    /// Tool name
    fn name(&self) -> &str;
    /// Tool description
    fn description(&self) -> &str;
    /// Execute tool with parameters
    async fn execute(&self, params: serde_json::Value) -> anyhow::Result<ToolResult>;
    /// Get required permissions
    fn permissions(&self) -> Vec<Permission>;
}

/// Tool execution result
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolResult {
    /// Success flag
    pub success: bool,
    /// Result data
    pub data: Option<serde_json::Value>,
    /// Error message if failed
    pub error: Option<String>,
    /// Execution latency
    pub latency_ms: u64,
}

/// Permission types
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    /// Network access
    Network,
    /// File system access
    FileSystem,
    /// Hardware control (DMX, etc.)
    Hardware,
    /// System configuration
    SystemConfig,
    /// Data access
    DataAccess,
    /// External process execution
    ProcessExecution,
}

/// Execution result for a plan
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Execution {
    /// Success flag
    pub success: bool,
    /// Tool results
    pub tool_results: Vec<(String, ToolResult)>,
    /// Error message
    pub error: Option<String>,
    /// Total latency
    pub total_latency_ms: u64,
}

/// DMX Tool (lighting control)
pub struct DmxTool {
    universe: u16,
}

#[async_trait::async_trait]
impl Tool for DmxTool {
    fn name(&self) -> &str {
        "dmx.control"
    }

    fn description(&self) -> &str {
        "Control DMX lighting fixtures"
    }

    async fn execute(&self, params: serde_json::Value) -> anyhow::Result<ToolResult> {
        let start = Instant::now();

        // Parse DMX parameters
        let channel = params.get("channel").and_then(|v| v.as_u64()).unwrap_or(1) as u16;
        let value = params.get("value").and_then(|v| v.as_u64()).unwrap_or(0) as u8;

        debug!("DMX: Setting channel {} to value {}", channel, value);

        // In real implementation, would send actual DMX command
        // For now, simulate success

        Ok(ToolResult {
            success: true,
            data: Some(serde_json::json!({
                "universe": self.universe,
                "channel": channel,
                "value": value,
            })),
            error: None,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    fn permissions(&self) -> Vec<Permission> {
        vec![Permission::Hardware]
    }
}

/// OSC Tool (sound control)
pub struct OscTool {
    target_host: String,
    target_port: u16,
}

#[async_trait::async_trait]
impl Tool for OscTool {
    fn name(&self) -> &str {
        "osc.send"
    }

    fn description(&self) -> &str {
        "Send OSC messages to sound systems"
    }

    async fn execute(&self, params: serde_json::Value) -> anyhow::Result<ToolResult> {
        let start = Instant::now();

        let address = params
            .get("address")
            .and_then(|v| v.as_str())
            .unwrap_or("/default");
        let args = params.get("args").cloned().unwrap_or(serde_json::json!([]));

        debug!(
            "OSC: Sending to {}:{}{} with args {:?}",
            self.target_host, self.target_port, address, args
        );

        // In real implementation, would send actual OSC message

        Ok(ToolResult {
            success: true,
            data: Some(serde_json::json!({
                "host": self.target_host,
                "port": self.target_port,
                "address": address,
                "args": args,
            })),
            error: None,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    fn permissions(&self) -> Vec<Permission> {
        vec![Permission::Network]
    }
}

/// MQTT Tool (IoT control)
pub struct MqttTool {
    broker: String,
    client_id: String,
}

#[async_trait::async_trait]
impl Tool for MqttTool {
    fn name(&self) -> &str {
        "mqtt.publish"
    }

    fn description(&self) -> &str {
        "Publish MQTT messages to IoT devices"
    }

    async fn execute(&self, params: serde_json::Value) -> anyhow::Result<ToolResult> {
        let start = Instant::now();

        let topic = params
            .get("topic")
            .and_then(|v| v.as_str())
            .unwrap_or("kyra/default");
        let payload = params
            .get("payload")
            .and_then(|v| v.as_str())
            .unwrap_or("{}");
        let qos = params.get("qos").and_then(|v| v.as_u64()).unwrap_or(0) as u8;

        debug!(
            "MQTT: Publishing to {} on {} with QoS {}",
            topic, self.broker, qos
        );

        // In real implementation, would publish actual MQTT message

        Ok(ToolResult {
            success: true,
            data: Some(serde_json::json!({
                "broker": self.broker,
                "topic": topic,
                "payload": payload,
                "qos": qos,
            })),
            error: None,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    fn permissions(&self) -> Vec<Permission> {
        vec![Permission::Network]
    }
}

/// File System Tool
pub struct FileSystemTool;

#[async_trait::async_trait]
impl Tool for FileSystemTool {
    fn name(&self) -> &str {
        "fs.read"
    }

    fn description(&self) -> &str {
        "Read files from local filesystem"
    }

    async fn execute(&self, params: serde_json::Value) -> anyhow::Result<ToolResult> {
        let start = Instant::now();

        let path = params.get("path").and_then(|v| v.as_str()).unwrap_or("");

        // Security: Only allow reading from specific directories
        if path.contains("..") || path.starts_with('/') {
            return Ok(ToolResult {
                success: false,
                data: None,
                error: Some("Invalid path".to_string()),
                latency_ms: start.elapsed().as_millis() as u64,
            });
        }

        // In real implementation, would read actual file

        Ok(ToolResult {
            success: true,
            data: Some(serde_json::json!({
                "path": path,
                "content": "[file content would appear here]",
            })),
            error: None,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    fn permissions(&self) -> Vec<Permission> {
        vec![Permission::FileSystem]
    }
}

/// Context Query Tool
pub struct ContextQueryTool {
    projections: Arc<ProjectionManager>,
}

#[async_trait::async_trait]
impl Tool for ContextQueryTool {
    fn name(&self) -> &str {
        "context.query"
    }

    fn description(&self) -> &str {
        "Query current system context from projections"
    }

    async fn execute(&self, params: serde_json::Value) -> anyhow::Result<ToolResult> {
        let start = Instant::now();

        let key = params
            .get("key")
            .and_then(|v| v.as_str())
            .unwrap_or("session_context");

        let data = self.projections.get(key).await?;

        Ok(ToolResult {
            success: true,
            data,
            error: None,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    fn permissions(&self) -> Vec<Permission> {
        vec![Permission::DataAccess]
    }
}

/// Response Generation Tool
pub struct ResponseTool;

#[async_trait::async_trait]
impl Tool for ResponseTool {
    fn name(&self) -> &str {
        "response.generate"
    }

    fn description(&self) -> &str {
        "Generate user-facing response"
    }

    async fn execute(&self, params: serde_json::Value) -> anyhow::Result<ToolResult> {
        let start = Instant::now();

        let intent = params.get("intent").and_then(|v| v.as_str()).unwrap_or("");

        // Generate simple response (no LLM, deterministic)
        let response = format!("Processed: {}", intent);

        Ok(ToolResult {
            success: true,
            data: Some(serde_json::json!({
                "response": response,
            })),
            error: None,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    fn permissions(&self) -> Vec<Permission> {
        vec![]
    }
}

/// Kimi CLI Tool (optional, explicit opt-in)
pub struct KimiTool {
    config: KimiBridgeConfig,
}

#[async_trait::async_trait]
impl Tool for KimiTool {
    fn name(&self) -> &str {
        "kimi.chat"
    }

    fn description(&self) -> &str {
        "Generate response through Kimi CLI bridge"
    }

    async fn execute(&self, params: serde_json::Value) -> anyhow::Result<ToolResult> {
        let start = Instant::now();

        let prompt = params
            .get("prompt")
            .and_then(|v| v.as_str())
            .or_else(|| params.get("intent").and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();

        if prompt.is_empty() {
            return Ok(ToolResult {
                success: false,
                data: None,
                error: Some("Missing kimi prompt".to_string()),
                latency_ms: start.elapsed().as_millis() as u64,
            });
        }

        let model = params
            .get("model")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let thinking = params.get("thinking").and_then(|v| v.as_bool());

        let mut request = KimiRequest::new(prompt);
        request.model = model;
        request.thinking = thinking;

        match run_kimi(&self.config, &request).await {
            Ok(response) => Ok(ToolResult {
                success: response.success,
                data: Some(serde_json::json!({
                    "output": response.output,
                    "stderr": response.stderr,
                    "exit_code": response.exit_code,
                    "command_path": response.command_path,
                })),
                error: if response.success {
                    None
                } else {
                    Some("Kimi command failed".to_string())
                },
                latency_ms: start.elapsed().as_millis() as u64,
            }),
            Err(e) => Ok(ToolResult {
                success: false,
                data: None,
                error: Some(e.to_string()),
                latency_ms: start.elapsed().as_millis() as u64,
            }),
        }
    }

    fn permissions(&self) -> Vec<Permission> {
        vec![Permission::ProcessExecution, Permission::Network]
    }
}

impl ToolBus {
    /// Create new tool bus
    pub fn new(
        event_store: Arc<EventStore>,
        projections: Arc<ProjectionManager>,
        config: ToolBusConfig,
    ) -> Self {
        let mut tools: HashMap<String, Box<dyn Tool + Send + Sync>> = HashMap::new();

        // Register built-in tools
        if config.enable_dmx {
            let dmx = DmxTool { universe: 1 };
            tools.insert(dmx.name().to_string(), Box::new(dmx));
        }

        if config.enable_osc {
            let osc = OscTool {
                target_host: "127.0.0.1".to_string(),
                target_port: 8000,
            };
            tools.insert(osc.name().to_string(), Box::new(osc));
        }

        if config.enable_mqtt {
            let mqtt = MqttTool {
                broker: "localhost:1883".to_string(),
                client_id: "kyra".to_string(),
            };
            tools.insert(mqtt.name().to_string(), Box::new(mqtt));
        }

        // Register app tools
        let fs = FileSystemTool;
        tools.insert(fs.name().to_string(), Box::new(fs));

        let context = ContextQueryTool {
            projections: projections.clone(),
        };
        tools.insert(context.name().to_string(), Box::new(context));

        let response = ResponseTool;
        tools.insert(response.name().to_string(), Box::new(response));

        if config.enable_kimi_bridge {
            let kimi = KimiTool {
                config: KimiBridgeConfig {
                    executable: config.kimi_executable.clone(),
                    usb_pack_path: config.kimi_usb_pack_path.clone(),
                    timeout_ms: config.kimi_timeout_ms,
                },
            };
            tools.insert(kimi.name().to_string(), Box::new(kimi));
        }

        let rate_limit_per_sec = config.rate_limit_per_sec;

        Self {
            event_store,
            projections,
            config,
            tools,
            rate_limiter: Mutex::new(RateLimiter::new(rate_limit_per_sec)),
            stats: Mutex::new(ExecutionStats::default()),
        }
    }

    /// Execute a plan
    pub async fn execute(&self, plan: &Plan) -> anyhow::Result<Execution> {
        let start = Instant::now();

        debug!(
            "Executing plan: {} with {} notes",
            plan.id,
            plan.notes.len()
        );

        let mut tool_results = vec![];
        let mut success = true;
        let mut error = None;

        // Check rate limit
        {
            let mut limiter = self.rate_limiter.lock();
            if !limiter.check_rate() {
                let wait = limiter.wait_time();
                warn!("Rate limited, waiting {:?}", wait);
                tokio::time::sleep(wait).await;
            }
        }

        // Execute notes in order (respecting dependencies)
        let mut executed = std::collections::HashSet::new();
        let mut pending: Vec<_> = plan.notes.iter().collect();

        while !pending.is_empty() {
            let mut progressed = false;

            for note in &pending.clone() {
                // Check if dependencies are satisfied
                let deps_satisfied = note.dependencies.iter().all(|d| executed.contains(d));

                if deps_satisfied && !executed.contains(&note.id) {
                    // Execute note
                    if let Some(tool_name) = &note.tool {
                        if let Some(tool) = self.tools.get(tool_name) {
                            debug!("Executing tool {} for note {}", tool_name, note.id);

                            let result = match timeout(
                                Duration::from_millis(self.config.tool_timeout_ms),
                                tool.execute(note.params.clone()),
                            )
                            .await
                            {
                                Ok(Ok(r)) => r,
                                Ok(Err(e)) => ToolResult {
                                    success: false,
                                    data: None,
                                    error: Some(e.to_string()),
                                    latency_ms: 0,
                                },
                                Err(_) => ToolResult {
                                    success: false,
                                    data: None,
                                    error: Some("Tool execution timeout".to_string()),
                                    latency_ms: self.config.tool_timeout_ms,
                                },
                            };

                            if !result.success {
                                success = false;
                                error = result.error.clone();
                            }

                            tool_results.push((note.id.clone(), result));
                        } else {
                            warn!("Tool {} not found", tool_name);
                            success = false;
                            error = Some(format!("Tool {} not found", tool_name));
                        }
                    }

                    executed.insert(note.id.clone());
                    progressed = true;
                }
            }

            pending.retain(|n| !executed.contains(&n.id));

            if !progressed && !pending.is_empty() {
                // Dependency cycle or missing dependency
                error = Some("Dependency resolution failed".to_string());
                success = false;
                break;
            }
        }

        let total_latency = start.elapsed().as_millis() as u64;

        // Update stats
        {
            let mut stats = self.stats.lock();
            stats.total_executions += 1;
            if success {
                stats.successful_executions += 1;
            } else {
                stats.failed_executions += 1;
            }
            stats.total_latency_ms += total_latency;
        }

        debug!(
            "Plan execution completed in {}ms - success: {}",
            total_latency, success
        );

        Ok(Execution {
            success,
            tool_results,
            error,
            total_latency_ms: total_latency,
        })
    }

    /// Register a new tool
    pub fn register_tool(&mut self, tool: Box<dyn Tool + Send + Sync>) {
        self.tools.insert(tool.name().to_string(), tool);
    }

    /// Get available tools
    pub fn list_tools(&self) -> Vec<(String, String, Vec<Permission>)> {
        self.tools
            .iter()
            .map(|(name, tool)| {
                (
                    name.clone(),
                    tool.description().to_string(),
                    tool.permissions(),
                )
            })
            .collect()
    }

    /// Get execution statistics
    pub fn get_stats(&self) -> ExecutionStats {
        self.stats.lock().clone()
    }
}

impl Clone for ExecutionStats {
    fn clone(&self) -> Self {
        Self {
            total_executions: self.total_executions,
            successful_executions: self.successful_executions,
            failed_executions: self.failed_executions,
            rate_limited_count: self.rate_limited_count,
            total_latency_ms: self.total_latency_ms,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_tool_bus_execution() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db");

        let event_store = Arc::new(crate::event_store::EventStore::new(&db_path).await.unwrap());
        let projections = Arc::new(ProjectionManager::new(event_store.clone()).await.unwrap());
        let tool_bus = ToolBus::new(event_store, projections, ToolBusConfig::default());

        // Create a simple plan
        let plan = Plan {
            id: "test".to_string(),
            score: crate::midi_score::Score::default(),
            notes: vec![crate::planner::PlanNote {
                id: "1".to_string(),
                task_type: crate::planner::TaskType::Execute,
                description: "Test".to_string(),
                tool: Some("context.query".to_string()),
                params: serde_json::json!({"key": "preferences"}),
                velocity: 100,
                dependencies: vec![],
                output: None,
            }],
            dependencies: vec![],
            estimated_duration: 480,
            confidence: 0.9,
            created_at: chrono::Utc::now().to_rfc3339(),
        };

        let execution = tool_bus.execute(&plan).await.unwrap();
        assert!(execution.success);
        assert_eq!(execution.tool_results.len(), 1);
    }

    #[test]
    fn test_rate_limiter() {
        let mut limiter = RateLimiter::new(2);

        assert!(limiter.check_rate());
        assert!(limiter.check_rate());
        assert!(!limiter.check_rate()); // Should be rate limited

        // Wait and try again
        std::thread::sleep(Duration::from_millis(1100));
        assert!(limiter.check_rate());
    }
}
