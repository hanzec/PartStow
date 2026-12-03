import { STATIC_ASSETS } from "../utils/assets";

interface BrandLogoProps {
  size?: number;
  className?: string;
  alt?: string;
}

export function BrandLogo({ size = 26, className, alt = "PartStow Logo" }: BrandLogoProps) {
  return (
    <img
      src={STATIC_ASSETS.logoSvg}
      alt={alt}
      width={size}
      height={size}
      className={className}
      draggable={false}
    />
  );
}
