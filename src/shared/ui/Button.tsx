import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-sm border border-transparent bg-clip-padding text-xs/relaxed font-medium whitespace-nowrap transition-[background-color,border-color,color,box-shadow,opacity,transform] duration-150 outline-none select-none focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-focus-ring active:not-aria-[haspopup]:scale-[0.98] disabled:pointer-events-none disabled:opacity-45 aria-invalid:border-negative aria-invalid:ring-2 aria-invalid:ring-negative/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-ink-1 text-surface-canvas hover:opacity-90",
        outline:
          "border-line bg-surface-card/70 text-ink-2 hover:border-hover-line hover:bg-hover hover:text-ink-1 aria-expanded:border-active-line aria-expanded:bg-active aria-expanded:text-ink-1",
        secondary:
          "border-line bg-surface-raised text-ink-1 hover:border-hover-line hover:bg-hover-strong aria-expanded:bg-active aria-expanded:text-ink-1",
        ghost:
          "text-ink-2 hover:bg-hover hover:text-ink-1 active:bg-hover-strong aria-expanded:bg-active aria-expanded:text-ink-1",
        destructive:
          "bg-negative/10 text-negative hover:bg-negative/18 focus-visible:border-negative/40 focus-visible:ring-negative/20",
        link: "text-accent-ink underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-7 gap-1.5 rounded-sm px-2.5 text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        xs: "h-5 gap-1 rounded-keycap px-2 text-2xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-2.5",
        sm: "h-6 gap-1 rounded-sm px-2 text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        lg: "h-8 gap-1.5 rounded-control px-3 text-ui has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 rounded-sm [&_svg:not([class*='size-'])]:size-3.5",
        "icon-xs": "size-5 rounded-keycap [&_svg:not([class*='size-'])]:size-2.5",
        "icon-sm": "size-6 rounded-sm [&_svg:not([class*='size-'])]:size-3",
        "icon-lg": "size-8 rounded-control [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button }
