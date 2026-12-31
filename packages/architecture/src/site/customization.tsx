import "@fontsource-variable/inter/opsz.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./brand.css";
import { createCustomization, customizeComponents } from "likec4/react";
import { BrandLogo, BrandLogoIcon } from "./brand-logo";
import { useTestStatusRenderNodes } from "./test-status-overlay";

// The LikeC4 site's UI slots (https://likec4.dev/tooling/customization/), read through
// likec4.app.config.ts by `likec4 serve` and `likec4 build`.
export default createCustomization({
  components: customizeComponents(({ wrap }) => ({
    Logo: BrandLogo,
    LogoIcon: BrandLogoIcon,
    LikeC4Diagram: wrap(({ Original, renderNodes, ...props }) => {
      const mergedRenderNodes = useTestStatusRenderNodes(renderNodes);
      return <Original {...props} renderNodes={mergedRenderNodes} />;
    }),
  })),
});
