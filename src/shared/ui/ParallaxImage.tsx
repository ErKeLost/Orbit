import { useCallback, useEffect, useState, useSyncExternalStore, type ComponentPropsWithRef, type Ref } from "react";
import type { ImgAutoParallaxElement } from "img-auto-parallax";
import { useAppearance } from "../../lib/appearance";
import "./parallax-image.css";

type ImageElement = HTMLImageElement | ImgAutoParallaxElement;

type Props = Omit<ComponentPropsWithRef<"img">, "ref" | "onLoad" | "onError"> & {
  ref?: Ref<ImageElement>;
  onImageLoad?: (image: ImageElement) => void;
  onError?: () => void;
  effect?: "image" | "wallpaper" | "static";
  intrinsic?: boolean;
  deferUntilHover?: boolean;
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "img-auto-parallax": Omit<Props, "effect" | "intrinsic" | "deferUntilHover" | "onImageLoad" | "onError" | "crossOrigin" | "referrerPolicy" | "fetchPriority" | "srcSet"> & {
        onload?: (event: Event) => void;
        onerror?: (event: Event) => void;
        crossorigin?: Props["crossOrigin"];
        referrerpolicy?: Props["referrerPolicy"];
        fetchpriority?: Props["fetchPriority"];
        srcset?: string;
        trigger: "self-hover" | "page-hover";
        strength: string;
        smoothing: string;
        model?: string;
        resolution?: string;
      };
    }
  }
}

const TAG = "img-auto-parallax";
const WALLPAPER_BASE_STRENGTH = 0.025;
const reducedMotion = typeof window === "undefined" ? undefined : window.matchMedia?.("(prefers-reduced-motion: reduce)");
const subscribeToMotion = (listener: () => void) => {
  reducedMotion?.addEventListener("change", listener);
  return () => reducedMotion?.removeEventListener("change", listener);
};
const prefersReducedMotion = () => reducedMotion?.matches ?? false;
let registration: Promise<unknown> | undefined;

function canUseParallax() {
  return typeof navigator !== "undefined" && "gpu" in navigator && Boolean(navigator.gpu)
    && typeof customElements !== "undefined" && typeof ResizeObserver !== "undefined"
    && typeof IntersectionObserver !== "undefined" && typeof OffscreenCanvas !== "undefined";
}

function isStillPhoto(src: string | undefined) {
  // Keep SVGs and known animated formats native so they retain their own rendering and animation.
  return !!src && !/^data:image\/(?:svg\+xml|gif|apng|x-icon|vnd\.microsoft\.icon)[;,]/i.test(src)
    && !/\.(?:svgz?|gif|apng|ico)(?:[?#]|$)/i.test(src);
}

/** Renders immediately as an image, then lets the Web Component take over on capable clients. */
export function ParallaxImage({
  effect = "image", intrinsic = false, deferUntilHover = false, ref, onImageLoad, onError,
  crossOrigin, fetchPriority, referrerPolicy, srcSet, onPointerEnter, ...props
}: Props) {
  const wallpaper = effect === "wallpaper";
  const enabled = useAppearance((state) => wallpaper ? state.wallpaperParallax : effect === "image" && state.imageParallax);
  const wallpaperPercent = useAppearance((state) => wallpaper ? state.wallpaperParallaxPercent : 100);
  const reduced = useSyncExternalStore(subscribeToMotion, prefersReducedMotion, () => false);
  const [hovered, setHovered] = useState(false);
  const active = enabled && !reduced && (!deferUntilHover || hovered) && isStillPhoto(props.src) && canUseParallax();
  const [registered, setRegistered] = useState(() => active && Boolean(customElements.get(TAG)));
  const attachRef = useCallback((element: ImageElement | null) => {
    if (typeof ref === "function") return ref(element);
    if (ref) ref.current = element;
  }, [ref]);

  useEffect(() => {
    if (!active || registered) return;
    let current = true;
    registration ??= import("img-auto-parallax/define");
    void registration.then(() => {
      if (current) setRegistered(true);
    }, () => undefined);
    return () => { current = false; };
  }, [active, registered]);

  if (!active || !registered) {
    return (
      <img
        {...props}
        ref={ref ? attachRef : undefined}
        crossOrigin={crossOrigin}
        referrerPolicy={referrerPolicy}
        fetchPriority={fetchPriority}
        srcSet={srcSet}
        onLoad={onImageLoad ? (event) => onImageLoad(event.currentTarget) : undefined}
        onError={onError}
        onPointerEnter={deferUntilHover ? (event) => {
          setHovered(true);
          onPointerEnter?.(event);
        } : onPointerEnter}
      />
    );
  }

  return (
    <img-auto-parallax
      {...props}
      ref={ref ? attachRef : undefined}
      crossorigin={crossOrigin}
      referrerpolicy={referrerPolicy}
      fetchpriority={fetchPriority}
      srcset={srcSet}
      onload={onImageLoad ? (event) => onImageLoad(event.currentTarget as ImgAutoParallaxElement) : undefined}
      onerror={onError}
      onPointerEnter={onPointerEnter}
      data-intrinsic={intrinsic ? "" : undefined}
      trigger={wallpaper ? "page-hover" : "self-hover"}
      strength={wallpaper ? String(WALLPAPER_BASE_STRENGTH * (wallpaperPercent / 100)) : "0.03"}
      smoothing={wallpaper ? "280" : "180"}
    />
  );
}
