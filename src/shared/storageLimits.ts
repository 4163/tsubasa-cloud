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
