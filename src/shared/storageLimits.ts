// Fixed storage limits keep cold recovery and overCeiling validation deterministic across machines.
export const SAFETY_BUFFER_MB = 512;
export const SAFETY_BUFFER_BYTES = SAFETY_BUFFER_MB * 1024 * 1024;
export const SAFETY_BUFFER_LABEL = `${SAFETY_BUFFER_MB} MB`;

export const MAX_SINGLE_FILE_GB = 14.5;
export const MAX_SINGLE_FILE_BYTES = MAX_SINGLE_FILE_GB * 1024 * 1024 * 1024;
export const MAX_SINGLE_FILE_LABEL = `${MAX_SINGLE_FILE_GB} GB`;

// Google Drive per-account rolling 24-hour upload limit.
export const DAILY_UPLOAD_LIMIT_GB = 750;
export const DAILY_UPLOAD_LIMIT_BYTES = DAILY_UPLOAD_LIMIT_GB * 1024 * 1024 * 1024;
export const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;

export const SMALL_UPLOAD_FAST_PATH_BYTES = 5 * 1024 * 1024;
export const CHUNK_ALIGNMENT_BYTES = 256 * 1024;
export const DEFAULT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
export const MAX_CHUNK_SIZE_BYTES = 32 * 1024 * 1024;
export const MAX_IN_FLIGHT_RAM_BYTES = 32 * 1024 * 1024;
