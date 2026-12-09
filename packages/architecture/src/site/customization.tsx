import "@fontsource-variable/inter/opsz.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./brand.css";
import { defineCustomComponents } from "likec4/react";
import { BrandLogo, BrandLogoIcon } from "./brand-logo";

// The LikeC4 site's UI slots (https://likec4.dev/tooling/customization/), read through
// likec4.app.config.ts by `likec4 serve` and `likec4 build`.
export default defineCustomComponents({
  LogoSvg: BrandLogo,
  LogoIconSvg: BrandLogoIcon,
});
