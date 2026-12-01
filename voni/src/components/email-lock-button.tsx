"use client";

import { useState } from "react";
import { LockKeyhole } from "lucide-react";
import { lockPage } from "@/app/email/actions";
import { LoadingButton } from "@/components/loading-button";

/**
 * The page's lock control, in the page header.
 *
 * The page cookie is also the write grant, so this one button both stops the
 * console rendering and revokes every action's authorisation. It used to sit at
 * the bottom of the Grafana card body, which is the last place an operator
 * looks for a page-level control.
 *
 * Success redirects to the password screen, and that redirect rejects this call
 * on purpose, so the rejection is swallowed; a real failure reaches the route's
 * error boundary rather than being reported as a locked page.
 */
export function EmailLockButton() {
  const [locking, setLocking] = useState(false);

  async function handleLockPage() {
    setLocking(true);
    try {
      await lockPage();
    } finally {
      setLocking(false);
    }
  }

  return (
    <LoadingButton
      type="button"
      variant="outline"
      pending={locking}
      pendingText="Locking…"
      icon={<LockKeyhole />}
      data-testid="email-lock-page"
      onClick={() => {
        void handleLockPage().catch(() => {});
      }}
    >
      Lock page
    </LoadingButton>
  );
}
