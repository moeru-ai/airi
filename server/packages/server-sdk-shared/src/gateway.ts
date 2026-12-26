/**
 * The largest request body that the AIRI API accepts on its inference routes, chat completions and responses.
 * It allows one maximum-size inline file with its JSON envelope. The API checks the sign-in before it reads a body
 * of this size. A client keeps each request under this size, for example by encoding its images smaller.
 */
export const INFERENCE_MAX_REQUEST_BYTES = 40 * 1024 * 1024
