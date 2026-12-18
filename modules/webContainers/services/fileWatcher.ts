

import { WebContainer } from "@webcontainer/api";

type MaybeAsync = void | Promise<void>;

export class FileCreationWatcher {
  private knownFiles: Set<string> = new Set();
  private knownFolders: Set<string> = new Set();
  private pollInterval: NodeJS.Timeout | null = null;
  private fileContents: Map<string, string> = new Map();
  private isRunning = false;
  private isChecking = false;
   private onFileDeletedCallback?: (filePath: string, parentPath: string) => MaybeAsync;
  private onFolderDeletedCallback?: (folderPath: string, parentPath: string) => MaybeAsync;
  private onFileRenamedCallback?: (oldPath: string, newPath: string, parentPath: string) => MaybeAsync;
  private onFolderRenamedCallback?: (oldPath: string, newPath: string, parentPath: string) => MaybeAsync;
  private onFileModifiedCallback?: (filePath: string, parentPath: string) => MaybeAsync;
  /**
   * Initialize the watcher
   */
  async initialize(
    instance: WebContainer,
    onFileCreated: (filePath: string, parentPath: string) => MaybeAsync,
    onFolderCreated: (folderPath: string, parentPath: string) => MaybeAsync,
    excludePaths: string[] = ['node_modules', '.git', '.next', 'dist', 'build'],
     options?: {
      onFileDeleted?: (filePath: string, parentPath: string) => MaybeAsync;
      onFolderDeleted?: (folderPath: string, parentPath: string) => MaybeAsync;
      onFileRenamed?: (oldPath: string, newPath: string, parentPath: string) => MaybeAsync;
      onFolderRenamed?: (oldPath: string, newPath: string, parentPath: string) => MaybeAsync;
      onFileModified?: (filePath: string, parentPath: string) => MaybeAsync;
    }
  ) {
    console.log("🔍 [FileWatcher] Initializing file creation watcher...");
    this.onFileDeletedCallback = options?.onFileDeleted;
    this.onFolderDeletedCallback = options?.onFolderDeleted;
    this.onFileRenamedCallback = options?.onFileRenamed;
    this.onFolderRenamedCallback = options?.onFolderRenamed;
    this.onFileModifiedCallback = options?.onFileModified;
    
    // Initial scan to populate known files/folders
    await this.scanFilesystem(instance, '', excludePaths);
    console.log(`✅ [FileWatcher] Initial scan complete: ${this.knownFiles.size} files, ${this.knownFolders.size} folders`);
    
    // Start polling
    this.startPolling(instance, onFileCreated, onFolderCreated, excludePaths);
  }


   private parentOf(p: string) {
    return p.includes('/') ? p.substring(0, p.lastIndexOf('/')) : '';
  }

   private async runSequentially(
    paths: string[],
    fn?: (path: string, parent: string) => MaybeAsync
  ) {
    if (!fn) return;
    for (const p of paths) {
      try {
        await fn(p, this.parentOf(p));   // each finishes before the next starts
      } catch (err) {
        console.error(`❌ [FileWatcher] callback failed for ${p}:`, err);
      }
    }
  }

  private isExcluded(path: string, excludePaths: string[]) {
  const segments = path.split('/');
  return excludePaths.some(e => segments.includes(e));
}
  
  /**
   * Recursively scan the filesystem
   */
  private async scanFilesystem(
    instance: WebContainer,
    currentPath: string,
    excludePaths: string[]
  ): Promise<void> {
    try {
      const entries = await instance.fs.readdir(currentPath.startsWith('/') ? currentPath : `/${currentPath}`, {
        withFileTypes: true
      });
      
      for (const entry of entries) {
        const fullPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;
        
        // Skip excluded paths
        if (this.isExcluded(fullPath, excludePaths)) {
          continue;
        }
        
          if (entry.isDirectory()) {
          this.knownFolders.add(fullPath);
          
          await this.scanFilesystem(instance, fullPath, excludePaths);
        } else if (entry.isFile()) {
          this.knownFiles.add(fullPath);
         
          try {
            const content = await instance.fs.readFile(`/${fullPath}`, 'utf-8');
            this.fileContents.set(fullPath, content);
          } catch (err) {
            
          }
        }
      
      }
    } catch (error) {
      // Ignore errors (directory might not exist yet)
    }
  }
  
  /**
   * Start polling for new files/folders
   */
  private startPolling(
    instance: WebContainer,
    onFileCreated: (filePath: string, parentPath: string) => MaybeAsync,
    onFolderCreated: (folderPath: string, parentPath: string) => MaybeAsync,
    excludePaths: string[]
  ) {
    if (this.isRunning) {
      console.warn("⚠️ [FileWatcher] Already running");
      return;
    }
    
    this.isRunning = true;
    
    this.pollInterval = setInterval(async () => {
      await this.checkForChanges(instance, '', onFileCreated, onFolderCreated, excludePaths);
    }, 2000); // Check every 2 seconds
    
    console.log("✅ [FileWatcher] Polling started (every 2s)");
  }
  
  /**
   * Check for new files/folders
   */
  private async checkForChanges(
  instance: WebContainer,
  currentPath: string,
  onFileCreated: (filePath: string, parentPath: string) => MaybeAsync,
  onFolderCreated: (folderPath: string, parentPath: string) => MaybeAsync,
  excludePaths: string[]
): Promise<void> {
  if (this.isChecking) return;
  this.isChecking = true;

  try {
    const currentFiles = new Set<string>();
    const currentFolders = new Set<string>();
    const newFileContents = new Map<string, string>();

    await this.scanCurrentState(instance, currentPath, excludePaths, currentFiles, currentFolders, newFileContents);

    const deletedFiles = Array.from(this.knownFiles).filter(f => !currentFiles.has(f));
    const addedFiles = Array.from(currentFiles).filter(f => !this.knownFiles.has(f));
    const deletedFolders = Array.from(this.knownFolders).filter(f => !currentFolders.has(f));
    const addedFolders = Array.from(currentFolders).filter(f => !this.knownFolders.has(f));

    // NEW: files that exist in both snapshots but whose content changed
    const modifiedFiles = Array.from(currentFiles).filter(f =>
      this.knownFiles.has(f) &&
      this.fileContents.has(f) &&
      newFileContents.has(f) &&
      this.fileContents.get(f) !== newFileContents.get(f)
    );

    // 1. Folder renames (unchanged from your version)
    if (this.onFolderRenamedCallback) {
      for (const deletedFolder of [...deletedFolders]) {
        const deletedChildren = deletedFiles
          .filter(f => f.startsWith(deletedFolder + '/'))
          .map(f => f.replace(deletedFolder + '/', ''));

        for (const newFolder of [...addedFolders]) {
          const newChildren = addedFiles
            .filter(f => f.startsWith(newFolder + '/'))
            .map(f => f.replace(newFolder + '/', ''));

          const deletedParent = this.parentOf(deletedFolder);
          const newParent = this.parentOf(newFolder);
          const sameParent = deletedParent === newParent;
          const sameChildren = [...deletedChildren].sort().join(',') === [...newChildren].sort().join(',');

          if (sameParent && sameChildren && deletedChildren.length > 0) {
            console.log(`📁 [FileWatcher] Folder renamed: ${deletedFolder} → ${newFolder}`);

            deletedFolders.splice(deletedFolders.indexOf(deletedFolder), 1);
            addedFolders.splice(addedFolders.indexOf(newFolder), 1);
            for (const f of addedFiles.filter(f => f.startsWith(newFolder + '/'))) {
              addedFiles.splice(addedFiles.indexOf(f), 1);
            }
            for (const f of deletedFiles.filter(f => f.startsWith(deletedFolder + '/'))) {
              deletedFiles.splice(deletedFiles.indexOf(f), 1);
            }

            try {
              await this.onFolderRenamedCallback(deletedFolder, newFolder, newParent);
            } catch (err) {
              console.error('❌ [FileWatcher] folder rename callback failed:', err);
            }
            break;
          }
        }
      }
    }

    // 2. NEW POSITION: create folders BEFORE file renames/moves,
    //    so the destination folder of a move exists in the tree
    await this.runSequentially(addedFolders, onFolderCreated);

    // 3. File renames / moves
    if (this.onFileRenamedCallback) {
      for (const deletedPath of [...deletedFiles]) {
        const deletedContent = this.fileContents.get(deletedPath);
        if (!deletedContent) continue;

        for (const newPath of [...addedFiles]) {
          if (newFileContents.get(newPath) === deletedContent) {
            console.log(`✏️ [FileWatcher] File renamed/moved: ${deletedPath} → ${newPath}`);

            deletedFiles.splice(deletedFiles.indexOf(deletedPath), 1);
            addedFiles.splice(addedFiles.indexOf(newPath), 1);

            try {
              await this.onFileRenamedCallback(deletedPath, newPath, this.parentOf(newPath));
            } catch (err) {
              console.error('❌ [FileWatcher] file rename callback failed:', err);
            }
            break;
          }
        }
      }
    }

    // 4. Deletions
    await this.runSequentially(deletedFiles, this.onFileDeletedCallback);
    await this.runSequentially(deletedFolders, this.onFolderDeletedCallback);

    // 5. File creations
    await this.runSequentially(addedFiles, onFileCreated);

    // 6. NEW: content modifications
    await this.runSequentially(modifiedFiles, this.onFileModifiedCallback);

    this.knownFiles = currentFiles;
    this.knownFolders = currentFolders;
    this.fileContents = newFileContents;
  } catch {
    // ignore
  } finally {
    this.isChecking = false;
  }
}

  private async scanCurrentState(
    instance: WebContainer,
    currentPath: string,
    excludePaths: string[],
    files: Set<string>,
    folders: Set<string>,
    fileContents: Map<string, string>
  ): Promise<void> {
    try {
      const entries = await instance.fs.readdir(currentPath.startsWith('/') ? currentPath : `/${currentPath}`, {
        withFileTypes: true
      });
      
      for (const entry of entries) {
        const fullPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;
        
        // Skip excluded paths
        if (this.isExcluded(fullPath, excludePaths)) {
          continue;
        }
        
        if (entry.isDirectory()) {
          folders.add(fullPath);
          // Recursively scan subdirectories
          await this.scanCurrentState(instance, fullPath, excludePaths, files, folders, fileContents);
        } else if (entry.isFile()) {
          files.add(fullPath);
          // Store file content for rename detection
          try {
            const content = await instance.fs.readFile(`/${fullPath}`, 'utf-8');
            fileContents.set(fullPath, content);
          } catch (err) {
            // Binary file or read error, skip content tracking
          }
        }
      }
    } catch (error) {
      // Ignore errors
    }
  }
  
  /**
   * Stop the watcher
   */
  stop() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
      this.isRunning = false;
      console.log("🛑 [FileWatcher] Polling stopped");
    }
  }
  
  /**
   * Reset the watcher (clear known files/folders)
   */
  reset() {
    this.knownFiles.clear();
    this.knownFolders.clear();
    this.fileContents.clear(); 
    console.log("🔄 [FileWatcher] Reset");
  }
}

// Export singleton instance
export const fileCreationWatcher = new FileCreationWatcher();