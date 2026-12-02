import * as React from "react"

import { cn } from "@/lib/utils"

function Card({
  className,
  size = "default",
  ...props
}: React.ComponentProps<"div"> & { size?: "default" | "sm" }) {
  return (
    <div
      data-slot="card"
      data-size={size}
      // The card is the container its header measures: a header cannot query
      // its own width, and "is this card wide enough for an action beside the
      // title" is a question about the card, not the viewport.
      className={cn(
        "group/card @container/card flex flex-col gap-(--card-spacing) overflow-hidden rounded-xl bg-card py-(--card-spacing) text-sm text-card-foreground ring-1 ring-foreground/10 [--card-spacing:--spacing(4)] has-data-[slot=card-footer]:pb-0 has-[>img:first-child]:pt-0 data-[size=sm]:[--card-spacing:--spacing(3)] data-[size=sm]:has-data-[slot=card-footer]:pb-0 *:[img:first-child]:rounded-t-xl *:[img:last-child]:rounded-b-xl",
        className
      )}
      {...props}
    />
  )
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-header"
      className={cn(
        // One column until the card itself is wide enough for an action beside
        // the title. The old header was always `1fr auto` whenever it had an
        // action, so at 390 px the action took its width first and the
        // description was crushed into the 88 px left over.
        "group/card-header grid auto-rows-min grid-cols-1 items-start gap-1 rounded-t-xl px-(--card-spacing)",
        "has-data-[slot=card-description]:grid-rows-[auto_auto] @max-[28rem]/card:grid-rows-none @max-[28rem]/card:gap-2",
        "has-data-[slot=card-action]:@min-[28rem]/card:grid-cols-[1fr_auto]",
        "[.border-b]:pb-(--card-spacing)",
        className
      )}
      {...props}
    />
  )
}

function CardTitle({
  className,
  // A card is its own section unless the page says otherwise: h2 stays the
  // default, so another route's cards keep their outline. `/email` has page
  // sections above its cards and passes `level={3}` at each call site.
  level = 2,
  as,
  ...props
}: React.ComponentProps<"div"> & {
  /** Heading level; the default matches a card that is its own section. */
  level?: 2 | 3 | 4;
  /** Render a non-heading element when the title is not part of the outline. */
  as?: "div" | "h2" | "h3" | "h4";
}) {
  const Tag = as ?? (`h${level}` as "h2" | "h3" | "h4");
  return (
    <Tag
      data-slot="card-title"
      className={cn(
        "font-heading text-base leading-snug font-medium group-data-[size=sm]/card:text-sm",
        className
      )}
      {...props}
    />
  )
}

function CardDescription({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

function CardAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-action"
      className={cn(
        "col-start-2 row-span-2 row-start-1 self-start justify-self-end",
        // Below 28rem the card has one column: the action drops under the
        // description at full width instead of holding a second column and
        // running the title into its pills.
        "@max-[28rem]/card:col-start-1 @max-[28rem]/card:row-span-1 @max-[28rem]/card:row-start-auto @max-[28rem]/card:justify-self-start",
        className
      )}
      {...props}
    />
  )
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-content"
      className={cn("px-(--card-spacing)", className)}
      {...props}
    />
  )
}

function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-footer"
      className={cn(
        "flex items-center rounded-b-xl border-t bg-muted/50 p-(--card-spacing)",
        className
      )}
      {...props}
    />
  )
}

export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardAction,
  CardDescription,
  CardContent,
}
