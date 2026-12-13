export interface DragEventLike {
  dataTransfer: DataTransfer | null;
}

interface WebkitFileSystemEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface WebkitFileSystemFileEntry extends WebkitFileSystemEntry {
  file(
    successCallback: (file: File) => void,
    errorCallback?: (error: DOMException) => void
  ): void;
}

interface WebkitFileSystemDirectoryReader {
  readEntries(
    successCallback: (entries: WebkitFileSystemEntry[]) => void,
    errorCallback?: (error: DOMException) => void
  ): void;
}

interface WebkitFileSystemDirectoryEntry extends WebkitFileSystemEntry {
  createReader(): WebkitFileSystemDirectoryReader;
}

function isFileEntry(entry: WebkitFileSystemEntry): entry is WebkitFileSystemFileEntry {
  return entry.isFile && typeof (entry as Partial<WebkitFileSystemFileEntry>).file === 'function';
}

function isDirectoryEntry(entry: WebkitFileSystemEntry): entry is WebkitFileSystemDirectoryEntry {
  return (
    entry.isDirectory &&
    typeof (entry as Partial<WebkitFileSystemDirectoryEntry>).createReader === 'function'
  );
}

type WebkitDataTransferItem = DataTransferItem & {
  webkitGetAsEntry?: () => WebkitFileSystemEntry | null;
};

type WebkitFile = File & {
  readonly webkitRelativePath?: string;
};

export function isInternalItemDrag(e: DragEventLike): boolean {
  return Boolean(e.dataTransfer?.types?.includes('application/x-tsubasa-items'));
}

export function isExternalFileDrag(e: DragEventLike): boolean {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  return types.includes('Files') && !types.includes('application/x-tsubasa-items');
}

export async function extractDataTransferEntries(
  dataTransfer: DataTransfer,
  basePath: string
): Promise<{ files: Array<{ file: File; virtualPath: string }>; emptyFolders: string[]; basePath: string }> {
  const cleanBase = basePath === '/' ? '' : basePath.replace(/\/+$/, '');
  const normalizedBase = cleanBase === '' ? '/' : cleanBase.startsWith('/') ? cleanBase : `/${cleanBase}`;
  const resultFiles: Array<{ file: File; virtualPath: string }> = [];
  const resultEmptyFolders: string[] = [];

  const rawFiles = Array.from(dataTransfer.files || []);
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];

  let hasDirectories = false;
  const entries: WebkitFileSystemEntry[] = [];
  for (const it of items) {
    const webkitItem = it as WebkitDataTransferItem;
    if (typeof webkitItem.webkitGetAsEntry === 'function') {
      const entry = webkitItem.webkitGetAsEntry();
      if (entry) {
        entries.push(entry);
        if (entry.isDirectory) {
          hasDirectories = true;
        }
      }
    }
  }

  // Use rawFiles directly when no directories were dropped to avoid async entry traversal.
  if (!hasDirectories && rawFiles.length > 0) {
    for (const f of rawFiles) {
      const rel = (f as WebkitFile).webkitRelativePath || f.name;
      resultFiles.push({
        file: f,
        virtualPath: `${cleanBase}/${rel}`.replace(/\/+/g, '/'),
      });
    }
    return { files: resultFiles, emptyFolders: resultEmptyFolders, basePath: normalizedBase };
  }

  // Fallback if entries failed to extract from items
  if (entries.length === 0 && rawFiles.length > 0) {
    for (const f of rawFiles) {
      const rel = (f as WebkitFile).webkitRelativePath || f.name;
      resultFiles.push({
        file: f,
        virtualPath: `${cleanBase}/${rel}`.replace(/\/+/g, '/'),
      });
    }
    return { files: resultFiles, emptyFolders: resultEmptyFolders, basePath: normalizedBase };
  }

  async function traverse(entry: WebkitFileSystemEntry, currentFolder: string) {
    if (isFileEntry(entry)) {
      await new Promise<void>((resolve) => {
        try {
          entry.file(
            (f: File) => {
              resultFiles.push({
                file: f,
                virtualPath: `${currentFolder}/${f.name}`.replace(/\/+/g, '/'),
              });
              resolve();
            },
            () => {
              if (currentFolder === cleanBase) {
                const match = rawFiles.find(
                  (rf) => rf.name === entry.name && !(rf as WebkitFile).webkitRelativePath?.includes('/')
                );
                if (match) {
                  resultFiles.push({
                    file: match,
                    virtualPath: `${currentFolder}/${match.name}`.replace(/\/+/g, '/'),
                  });
                }
              }
              resolve();
            }
          );
        } catch {
          resolve();
        }
      });
    } else if (isDirectoryEntry(entry)) {
      const nextFolder = `${currentFolder}/${entry.name}`.replace(/\/+/g, '/');
      const dirReader = entry.createReader();
      const childEntries: WebkitFileSystemEntry[] = [];
      let readError = false;

      const readBatch = async (): Promise<void> => {
        return new Promise<void>((resolve) => {
          dirReader.readEntries(
            async (results: WebkitFileSystemEntry[]) => {
              if (results && results.length > 0) {
                childEntries.push(...results);
                await readBatch();
              }
              resolve();
            },
            () => {
              readError = true;
              resolve();
            }
          );
        });
      };

      await readBatch();

      if (childEntries.length === 0) {
        if (!readError) {
          resultEmptyFolders.push(nextFolder);
        }
      } else {
        for (const child of childEntries) {
          await traverse(child, nextFolder);
        }
      }
    }
  }

  for (const entry of entries) {
    await traverse(entry, cleanBase);
  }

  return { files: resultFiles, emptyFolders: resultEmptyFolders, basePath: normalizedBase };
}
