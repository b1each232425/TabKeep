pub fn edge_id() -> Option<&'static str> {
    if cfg!(debug_assertions) {
        return None;
    }
    option_env!("TABKEEP_EDGE_EXTENSION_ID").filter(|id| !id.is_empty())
}
