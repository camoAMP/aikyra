//! Planner Agent - Generates actions (Plan phase of Plan → Act → Critique)
//!
//! Target latency: 150-250ms for planning loop

use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Instant;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::config::{tracks, velocity};
use crate::cqrs::ProjectionManager;
use crate::event_store::EventStore;
use crate::midi_score::{cc_numbers, measures, note_numbers, MidiNote, Score, ScoreBuilder};

/// Planner generates action plans from user intent
pub struct Planner {
    /// Event store reference
    event_store: Arc<EventStore>,
    /// Projections reference
    projections: Arc<ProjectionManager>,
    /// Planning statistics
    stats: PlanningStats,
}

/// Planning statistics
#[derive(Debug, Default)]
pub struct PlanningStats {
    /// Total plans generated
    pub total_plans: u64,
    /// Total planning time
    pub total_planning_time_ms: u64,
    /// Average latency
    pub avg_latency_ms: u64,
}

/// Generated plan
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Plan {
    /// Plan ID
    pub id: String,
    /// MIDI score representation
    pub score: Score,
    /// Atomic notes (tasks)
    pub notes: Vec<PlanNote>,
    /// Dependencies between notes
    pub dependencies: Vec<(String, String)>,
    /// Estimated duration (ticks)
    pub estimated_duration: u32,
    /// Confidence score
    pub confidence: f32,
    /// Created at
    pub created_at: String,
}

/// Plan note (executable task)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlanNote {
    /// Note ID
    pub id: String,
    /// Task type
    pub task_type: TaskType,
    /// Description
    pub description: String,
    /// Tool to use (if any)
    pub tool: Option<String>,
    /// Parameters
    pub params: serde_json::Value,
    /// Velocity (priority)
    pub velocity: u8,
    /// Dependencies (note IDs)
    pub dependencies: Vec<String>,
    /// Output destination
    pub output: Option<String>,
}

/// Task types
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskType {
    /// Parse/understand input
    Parse,
    /// Analyze context
    Analyze,
    /// Generate plan
    Plan,
    /// Execute action
    Execute,
    /// Validate result
    Validate,
    /// Report result
    Report,
    /// Learn from outcome
    Learn,
}

impl TaskType {
    /// Get MIDI note number for task type
    pub fn note_number(&self) -> u8 {
        match self {
            TaskType::Parse => note_numbers::PARSE,
            TaskType::Analyze => note_numbers::ANALYZE,
            TaskType::Plan => note_numbers::PLAN,
            TaskType::Execute => note_numbers::EXECUTE,
            TaskType::Validate => note_numbers::VALIDATE,
            TaskType::Report => note_numbers::REPORT,
            TaskType::Learn => note_numbers::LEARN,
        }
    }
}

/// Intent classification
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassifiedIntent {
    /// Raw text
    pub text: String,
    /// Intent category
    pub category: IntentCategory,
    /// Extracted entities
    pub entities: Vec<Entity>,
    /// Confidence
    pub confidence: f32,
}

/// Intent categories
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntentCategory {
    /// Query information
    Query,
    /// Execute action
    Action,
    /// Configure system
    Configure,
    /// Learn/Teach
    Learn,
    /// Debug/Diagnose
    Debug,
    /// Unknown
    Unknown,
}

/// Extracted entity
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entity {
    /// Entity type
    pub entity_type: String,
    /// Entity value
    pub value: String,
    /// Position in text
    pub position: (usize, usize),
}

impl Planner {
    /// Create new planner
    pub fn new(event_store: Arc<EventStore>, projections: Arc<ProjectionManager>) -> Self {
        Self {
            event_store,
            projections,
            stats: PlanningStats::default(),
        }
    }

    /// Generate plan from user intent
    /// Target latency: 150-250ms
    pub async fn plan(&self, intent: &str) -> anyhow::Result<Plan> {
        let start = Instant::now();

        debug!("Planning for intent: {}", intent);

        // Step 1: Classify intent (regex-based, ~2ms)
        let classified = self.classify_intent(intent).await?;
        debug!(
            "Classified intent: {:?} (confidence: {})",
            classified.category, classified.confidence
        );

        // Step 2: Check for matching macros (O(1) lookup)
        let macros = self.projections.get_active_macros().await?;
        for (trigger, macro_def) in &macros.macros {
            if intent.contains(trigger) {
                debug!("Found matching macro: {}", macro_def.name);
                let plan = self.expand_macro(macro_def, intent).await?;
                return Ok(plan);
            }
        }

        // Step 3: Check for matching rules (O(1) lookup)
        let rules = self.projections.get_active_rules().await?;
        for (pattern, rule) in &rules.rules {
            if self.matches_pattern(intent, pattern) {
                debug!("Found matching rule: {} -> {}", pattern, rule.action);
                let plan = self.apply_rule(rule, intent).await?;
                return Ok(plan);
            }
        }

        // Step 4: Generate plan based on intent category
        let plan = match classified.category {
            IntentCategory::Query => self.plan_query(&classified).await?,
            IntentCategory::Action => self.plan_action(&classified).await?,
            IntentCategory::Configure => self.plan_configure(&classified).await?,
            IntentCategory::Learn => self.plan_learn(&classified).await?,
            IntentCategory::Debug => self.plan_debug(&classified).await?,
            IntentCategory::Unknown => self.plan_fallback(&classified).await?,
        };

        let elapsed = start.elapsed().as_millis() as u64;
        debug!("Planning completed in {}ms", elapsed);

        // Record outcome for learning
        if elapsed > 250 {
            warn!("Planning exceeded latency budget: {}ms", elapsed);
        }

        Ok(plan)
    }

    /// Classify intent using regex patterns (deterministic, ~2ms)
    async fn classify_intent(&self, text: &str) -> anyhow::Result<ClassifiedIntent> {
        let text_lower = text.to_lowercase();

        // Simple regex-based classification (no ML, fully deterministic)
        let category = if self.matches_any(
            &text_lower,
            &["what", "how", "when", "where", "why", "who", "?"],
        ) {
            IntentCategory::Query
        } else if self.matches_any(
            &text_lower,
            &["do", "execute", "run", "start", "stop", "set", "change"],
        ) {
            IntentCategory::Action
        } else if self.matches_any(
            &text_lower,
            &["config", "setting", "preference", "enable", "disable"],
        ) {
            IntentCategory::Configure
        } else if self.matches_any(&text_lower, &["learn", "remember", "teach", "pattern"]) {
            IntentCategory::Learn
        } else if self.matches_any(&text_lower, &["debug", "error", "problem", "issue", "log"]) {
            IntentCategory::Debug
        } else {
            IntentCategory::Unknown
        };

        // Extract simple entities (quoted strings, numbers)
        let entities = self.extract_entities(text);

        Ok(ClassifiedIntent {
            text: text.to_string(),
            category,
            entities,
            confidence: 0.8, // Deterministic confidence
        })
    }

    /// Check if text matches any pattern
    fn matches_any(&self, text: &str, patterns: &[&str]) -> bool {
        patterns.iter().any(|p| text.contains(p))
    }

    /// Extract entities from text
    fn extract_entities(&self, text: &str) -> Vec<Entity> {
        let mut entities = vec![];

        // Extract quoted strings
        for (start, part) in text.split('"').enumerate() {
            if start % 2 == 1 {
                // Inside quotes
                entities.push(Entity {
                    entity_type: "quoted".to_string(),
                    value: part.to_string(),
                    position: (0, 0), // Simplified
                });
            }
        }

        // Extract numbers
        for word in text.split_whitespace() {
            if let Ok(num) = word.parse::<f64>() {
                entities.push(Entity {
                    entity_type: "number".to_string(),
                    value: num.to_string(),
                    position: (0, 0),
                });
            }
        }

        entities
    }

    /// Check if intent matches pattern
    fn matches_pattern(&self, intent: &str, pattern: &str) -> bool {
        // Simple substring matching (can be extended to regex)
        intent.to_lowercase().contains(&pattern.to_lowercase())
    }

    /// Expand macro into plan
    async fn expand_macro(
        &self,
        macro_def: &crate::midi_score::Macro,
        intent: &str,
    ) -> anyhow::Result<Plan> {
        let mut notes = vec![];

        for midi_note in &macro_def.notes {
            notes.push(PlanNote {
                id: format!("{}_{}", macro_def.id, midi_note.id),
                task_type: TaskType::Execute, // Macros are pre-validated
                description: midi_note.description.clone(),
                tool: midi_note.output.clone(),
                params: serde_json::json!({"intent": intent}),
                velocity: midi_note.velocity,
                dependencies: midi_note.dependencies.clone(),
                output: midi_note.output.clone(),
            });
        }

        let score = self.notes_to_score(&notes)?;

        Ok(Plan {
            id: Uuid::new_v4().to_string(),
            score,
            notes,
            dependencies: vec![],
            estimated_duration: 960, // 2 quarter notes
            confidence: 0.95,        // Macros have high confidence
            created_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    /// Apply rule to generate plan
    async fn apply_rule(
        &self,
        rule: &crate::cqrs::LearnedRule,
        intent: &str,
    ) -> anyhow::Result<Plan> {
        let notes = vec![
            PlanNote {
                id: format!("rule_{}_1", rule.rule_id),
                task_type: TaskType::Parse,
                description: format!("Parse: {}", intent),
                tool: None,
                params: serde_json::json!({"intent": intent}),
                velocity: velocity::MEDIUM,
                dependencies: vec![],
                output: None,
            },
            PlanNote {
                id: format!("rule_{}_2", rule.rule_id),
                task_type: TaskType::Execute,
                description: format!("Execute rule: {}", rule.action),
                tool: Some(rule.action.clone()),
                params: serde_json::json!({"intent": intent}),
                velocity: rule.velocity,
                dependencies: vec![format!("rule_{}_1", rule.rule_id)],
                output: None,
            },
        ];

        let score = self.notes_to_score(&notes)?;
        let dependencies = vec![(notes[0].id.clone(), notes[1].id.clone())];

        Ok(Plan {
            id: Uuid::new_v4().to_string(),
            score,
            notes,
            dependencies,
            estimated_duration: 960,
            confidence: rule.confidence,
            created_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    /// Plan for query intent
    async fn plan_query(&self, intent: &ClassifiedIntent) -> anyhow::Result<Plan> {
        let notes = vec![
            PlanNote {
                id: format!("query_{}_parse", Uuid::new_v4()),
                task_type: TaskType::Parse,
                description: format!("Parse query: {}", intent.text),
                tool: None,
                params: serde_json::to_value(intent)?,
                velocity: velocity::MEDIUM,
                dependencies: vec![],
                output: None,
            },
            PlanNote {
                id: format!("query_{}_analyze", Uuid::new_v4()),
                task_type: TaskType::Analyze,
                description: "Analyze context".to_string(),
                tool: Some("context.query".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::MEDIUM,
                dependencies: vec![format!("query_{}_parse", Uuid::new_v4())],
                output: None,
            },
            PlanNote {
                id: format!("query_{}_report", Uuid::new_v4()),
                task_type: TaskType::Report,
                description: "Generate response".to_string(),
                tool: Some("response.generate".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::HIGH,
                dependencies: vec![format!("query_{}_analyze", Uuid::new_v4())],
                output: Some("user".to_string()),
            },
        ];

        let score = self.notes_to_score(&notes)?;
        let dependencies = vec![
            (notes[0].id.clone(), notes[1].id.clone()),
            (notes[1].id.clone(), notes[2].id.clone()),
        ];

        Ok(Plan {
            id: Uuid::new_v4().to_string(),
            score,
            notes,
            dependencies,
            estimated_duration: 1440,
            confidence: intent.confidence,
            created_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    /// Plan for action intent
    async fn plan_action(&self, intent: &ClassifiedIntent) -> anyhow::Result<Plan> {
        let notes = vec![
            PlanNote {
                id: format!("action_{}_parse", Uuid::new_v4()),
                task_type: TaskType::Parse,
                description: format!("Parse action: {}", intent.text),
                tool: None,
                params: serde_json::to_value(intent)?,
                velocity: velocity::MEDIUM,
                dependencies: vec![],
                output: None,
            },
            PlanNote {
                id: format!("action_{}_plan", Uuid::new_v4()),
                task_type: TaskType::Plan,
                description: "Plan execution".to_string(),
                tool: Some("planner.decompose".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::HIGH,
                dependencies: vec![format!("action_{}_parse", Uuid::new_v4())],
                output: None,
            },
            PlanNote {
                id: format!("action_{}_execute", Uuid::new_v4()),
                task_type: TaskType::Execute,
                description: "Execute action".to_string(),
                tool: Some("tool_bus.execute".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::HIGH,
                dependencies: vec![format!("action_{}_plan", Uuid::new_v4())],
                output: None,
            },
            PlanNote {
                id: format!("action_{}_validate", Uuid::new_v4()),
                task_type: TaskType::Validate,
                description: "Validate result".to_string(),
                tool: Some("critic.validate".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::HIGH,
                dependencies: vec![format!("action_{}_execute", Uuid::new_v4())],
                output: None,
            },
            PlanNote {
                id: format!("action_{}_report", Uuid::new_v4()),
                task_type: TaskType::Report,
                description: "Report outcome".to_string(),
                tool: Some("response.generate".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::MEDIUM,
                dependencies: vec![format!("action_{}_validate", Uuid::new_v4())],
                output: Some("user".to_string()),
            },
        ];

        let score = self.notes_to_score(&notes)?;
        let dependencies = vec![
            (notes[0].id.clone(), notes[1].id.clone()),
            (notes[1].id.clone(), notes[2].id.clone()),
            (notes[2].id.clone(), notes[3].id.clone()),
            (notes[3].id.clone(), notes[4].id.clone()),
        ];

        Ok(Plan {
            id: Uuid::new_v4().to_string(),
            score,
            notes,
            dependencies,
            estimated_duration: 2400,
            confidence: intent.confidence * 0.9,
            created_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    /// Plan for configure intent
    async fn plan_configure(&self, intent: &ClassifiedIntent) -> anyhow::Result<Plan> {
        // Similar to action but with config tools
        self.plan_action(intent).await
    }

    /// Plan for learn intent
    async fn plan_learn(&self, intent: &ClassifiedIntent) -> anyhow::Result<Plan> {
        let notes = vec![
            PlanNote {
                id: format!("learn_{}_parse", Uuid::new_v4()),
                task_type: TaskType::Parse,
                description: format!("Parse learning request: {}", intent.text),
                tool: None,
                params: serde_json::to_value(intent)?,
                velocity: velocity::MEDIUM,
                dependencies: vec![],
                output: None,
            },
            PlanNote {
                id: format!("learn_{}_learn", Uuid::new_v4()),
                task_type: TaskType::Learn,
                description: "Process learning".to_string(),
                tool: Some("learning.process".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::MEDIUM,
                dependencies: vec![format!("learn_{}_parse", Uuid::new_v4())],
                output: None,
            },
            PlanNote {
                id: format!("learn_{}_report", Uuid::new_v4()),
                task_type: TaskType::Report,
                description: "Confirm learning".to_string(),
                tool: Some("response.generate".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::MEDIUM,
                dependencies: vec![format!("learn_{}_learn", Uuid::new_v4())],
                output: Some("user".to_string()),
            },
        ];

        let score = self.notes_to_score(&notes)?;
        let dependencies = vec![
            (notes[0].id.clone(), notes[1].id.clone()),
            (notes[1].id.clone(), notes[2].id.clone()),
        ];

        Ok(Plan {
            id: Uuid::new_v4().to_string(),
            score,
            notes,
            dependencies,
            estimated_duration: 1440,
            confidence: intent.confidence,
            created_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    /// Plan for debug intent
    async fn plan_debug(&self, intent: &ClassifiedIntent) -> anyhow::Result<Plan> {
        let notes = vec![
            PlanNote {
                id: format!("debug_{}_parse", Uuid::new_v4()),
                task_type: TaskType::Parse,
                description: format!("Parse debug request: {}", intent.text),
                tool: None,
                params: serde_json::to_value(intent)?,
                velocity: velocity::MEDIUM,
                dependencies: vec![],
                output: None,
            },
            PlanNote {
                id: format!("debug_{}_analyze", Uuid::new_v4()),
                task_type: TaskType::Analyze,
                description: "Analyze logs".to_string(),
                tool: Some("debug.analyze".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::HIGH,
                dependencies: vec![format!("debug_{}_parse", Uuid::new_v4())],
                output: None,
            },
            PlanNote {
                id: format!("debug_{}_report", Uuid::new_v4()),
                task_type: TaskType::Report,
                description: "Report findings".to_string(),
                tool: Some("response.generate".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::MEDIUM,
                dependencies: vec![format!("debug_{}_analyze", Uuid::new_v4())],
                output: Some("user".to_string()),
            },
        ];

        let score = self.notes_to_score(&notes)?;
        let dependencies = vec![
            (notes[0].id.clone(), notes[1].id.clone()),
            (notes[1].id.clone(), notes[2].id.clone()),
        ];

        Ok(Plan {
            id: Uuid::new_v4().to_string(),
            score,
            notes,
            dependencies,
            estimated_duration: 1440,
            confidence: intent.confidence,
            created_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    /// Fallback plan for unknown intents
    async fn plan_fallback(&self, intent: &ClassifiedIntent) -> anyhow::Result<Plan> {
        let notes = vec![
            PlanNote {
                id: format!("fallback_{}_parse", Uuid::new_v4()),
                task_type: TaskType::Parse,
                description: format!("Parse (fallback): {}", intent.text),
                tool: None,
                params: serde_json::to_value(intent)?,
                velocity: velocity::LOW,
                dependencies: vec![],
                output: None,
            },
            PlanNote {
                id: format!("fallback_{}_report", Uuid::new_v4()),
                task_type: TaskType::Report,
                description: "Request clarification".to_string(),
                tool: Some("response.clarify".to_string()),
                params: serde_json::json!({}),
                velocity: velocity::MEDIUM,
                dependencies: vec![format!("fallback_{}_parse", Uuid::new_v4())],
                output: Some("user".to_string()),
            },
        ];

        let score = self.notes_to_score(&notes)?;
        let dependencies = vec![(notes[0].id.clone(), notes[1].id.clone())];

        Ok(Plan {
            id: Uuid::new_v4().to_string(),
            score,
            notes,
            dependencies,
            estimated_duration: 960,
            confidence: 0.5,
            created_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    /// Convert plan notes to MIDI score
    fn notes_to_score(&self, notes: &[PlanNote]) -> anyhow::Result<Score> {
        let mut builder = ScoreBuilder::new().tempo(120).time_signature(4, 4);

        for note in notes {
            builder = builder
                .track(tracks::RUST_CORE)
                .measure(measures::MAP)
                .note(note.task_type.note_number(), note.velocity, 480);
        }

        Ok(builder.build())
    }

    /// Get planning statistics
    pub fn get_stats(&self) -> &PlanningStats {
        &self.stats
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_plan_query() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db");

        let event_store = Arc::new(crate::event_store::EventStore::new(&db_path).await.unwrap());
        let projections = Arc::new(ProjectionManager::new(event_store.clone()).await.unwrap());
        let planner = Planner::new(event_store, projections);

        let plan = planner.plan("What is the current status?").await.unwrap();
        assert!(!plan.notes.is_empty());
        assert_eq!(plan.notes[0].task_type, TaskType::Parse);
    }

    #[tokio::test]
    async fn test_plan_action() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db");

        let event_store = Arc::new(crate::event_store::EventStore::new(&db_path).await.unwrap());
        let projections = Arc::new(ProjectionManager::new(event_store.clone()).await.unwrap());
        let planner = Planner::new(event_store, projections);

        let plan = planner.plan("Execute the backup task").await.unwrap();
        assert!(!plan.notes.is_empty());
        assert!(plan.notes.iter().any(|n| n.task_type == TaskType::Execute));
    }
}
