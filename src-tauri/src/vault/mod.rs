pub mod bookmark;
pub mod fs;
pub mod mover;
pub mod parser;
pub mod watcher;

pub use bookmark::{fetch_bookmark_metadata, BookmarkError, BookmarkMetadata};
pub use fs::{
    NoteFileContent, SavedAsset, VaultError, VaultFs, VaultTreeNode, WriteReceipt,
};
pub use mover::{apply_move_plan, plan_move_or_rename, FilePatchPreview, MovePatchKind, MovePlan, MoveReceipt};
pub use parser::{
    extract_note_meta, patch_yaml_frontmatter, ParsedHeading, ParsedNoteMeta, ParsedTask,
    ParsedWikilink,
};
pub use watcher::{SelfWriteTracker, VaultWatchEvent, VaultWatcher};
