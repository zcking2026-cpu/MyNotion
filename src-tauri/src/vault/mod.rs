pub mod bookmark;
pub mod exporter;
pub mod external;
pub mod fs;
pub mod mover;
pub mod parser;
pub mod watcher;

pub use bookmark::{fetch_bookmark_metadata, BookmarkError, BookmarkMetadata};
pub use exporter::{export_note_bundle, ExportFormat, ExportReceipt};
pub use external::{
    classify_vault_eligible_path, ingest_os_markdown_paths, is_external_markdown_extension,
    is_safe_raster_image_extension, open_validated_external_file, validate_and_open_external_media,
    validate_parent_dir_handle, ExternalFileGrant, ExternalFileRegistry, ExternalMarkdownFile,
    ExternalWatchEvent, ExternalWriteMode, ExternalWriteOutcome, ImportedExternalNote,
    MarkdownOpenTarget, MdDragState, OpenDeliveryState, PendingOpenEnvelope,
    RegisterOpenListenerResult, ValidatedExternalFile, ValidatedExternalMedia,
    VaultPromotionCandidate, VaultPromotionList, MAX_EXTERNAL_MD_BYTES,
};
pub use fs::{
    NoteFileContent, SavedAsset, VaultError, VaultFs, VaultTreeNode, WriteReceipt,
};
pub use mover::{
    apply_move_plan, move_page_subtree, plan_move_or_rename, FilePatchPreview, MovePatchKind,
    MovePlan, MoveReceipt, MovedNoteSummary, PageSubtreeMoveInput, PageSubtreeMoveReceipt,
};
pub use parser::{
    extract_note_meta, patch_yaml_frontmatter, ParsedHeading, ParsedNoteMeta, ParsedTask,
    ParsedWikilink,
};
pub use watcher::{SelfWriteTracker, VaultWatchEvent, VaultWatcher};
