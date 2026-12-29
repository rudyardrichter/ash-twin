pub fn test_media() -> std::sync::Arc<dyn object_store::ObjectStore> {
    std::sync::Arc::new(object_store::memory::InMemory::new())
}
