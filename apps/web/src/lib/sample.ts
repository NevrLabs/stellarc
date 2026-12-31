/**
 * True in a build or dev run made with `VITE_SAMPLE_DATA=1`: the app shows the
 * sample data of `fixtures/` and never asks a server. Every other build shows
 * only what the server says. It is decided when building, so neither can turn
 * into the other.
 */
export const SAMPLE = import.meta.env.VITE_SAMPLE_DATA === "1";
