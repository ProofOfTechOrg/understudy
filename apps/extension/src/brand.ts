/**
 * True only in a bundle built with `EXTENSION_BRAND=nomix`. It is a compile-time
 * constant, so each brand's bundle leaves the other brand's code out.
 */
export const NOMIX_BRAND =
  typeof __NOMIX_BRAND__ !== "undefined" && __NOMIX_BRAND__;
