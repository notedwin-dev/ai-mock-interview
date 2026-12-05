"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { registerAction } from "@/lib/auth/actions";
import {
  AUDIO_PROCESSING_NOTICE,
  AUDIO_PROCESSING_NOTICE_VERSION,
} from "@/lib/auth/audio-consent";
import type { AuthFormState } from "@/lib/auth/validation";

const initialState: AuthFormState = {};

const LABEL_CLASS = "text-sm font-medium text-ink-soft";

export function SignUpForm() {
  const [state, formAction, pending] = useActionState(
    registerAction,
    initialState,
  );
  const [role, setRole] = useState("candidate");
  const [noticeOpen, setNoticeOpen] = useState(false);
  const noticeTriggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const wasNoticeOpenRef = useRef(false);

  // Move focus into the dialog on open and return it to the trigger on close
  // (Escape, overlay click or the Close button all use setNoticeOpen(false)).
  useEffect(() => {
    if (noticeOpen) {
      wasNoticeOpenRef.current = true;
      closeButtonRef.current?.focus();
    } else if (wasNoticeOpenRef.current) {
      wasNoticeOpenRef.current = false;
      noticeTriggerRef.current?.focus();
    }
  }, [noticeOpen]);

  // Escape dismisses; Tab and Shift+Tab stay inside the modal while it is open.
  useEffect(() => {
    if (!noticeOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setNoticeOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [noticeOpen]);

  return (
    <>
      <form action={formAction} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="displayName" className={LABEL_CLASS}>
            Display name
          </label>
          <input
            id="displayName"
            name="displayName"
            type="text"
            required
            maxLength={100}
            autoComplete="name"
            className="field"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="email" className={LABEL_CLASS}>
            Email
          </label>
          <input
            id="email"
            name="email"
            type="email"
            required
            autoComplete="email"
            className="field"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="password" className={LABEL_CLASS}>
            Password
          </label>
          <input
            id="password"
            name="password"
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            className="field"
          />
          <p className="text-xs text-ink-muted">
            At least 8 characters with a letter and a digit.
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="role" className={LABEL_CLASS}>
            Role
          </label>
          <select
            id="role"
            name="role"
            value={role}
            onChange={(event) => setRole(event.target.value)}
            className="field"
          >
            <option value="candidate">Candidate — practise interviews</option>
            <option value="recruiter">Recruiter — discover public profiles</option>
          </select>
        </div>

        {role === "candidate" ? (
          <div className="flex flex-col gap-2 rounded-2xl border border-line bg-surface px-4 py-3">
            <p className={LABEL_CLASS}>Audio processing acknowledgement</p>
            <label className="flex items-start gap-2 text-sm text-ink-soft">
              <input
                type="checkbox"
                name="audioConsent"
                value="on"
                className="mt-1"
                required
              />
              <span>
                I have read and acknowledge the{" "}
                <button
                  type="button"
                  ref={noticeTriggerRef}
                  onClick={() => setNoticeOpen(true)}
                  className="text-emerald-300 underline decoration-emerald-300 underline-offset-4"
                >
                  audio processing notice
                </button>
                . Voice interviews cannot run without it.
              </span>
            </label>
          </div>
        ) : null}

        {state.error ? (
          <p role="alert" className="text-sm text-red-400">
            {state.error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={pending}
          className="mt-2 h-11 w-full cursor-pointer rounded-full bg-emerald-400 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {pending ? "Creating account…" : "Create account"}
        </button>
      </form>

      {noticeOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setNoticeOpen(false);
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="audio-notice-title"
            className="w-full max-w-lg rounded-2xl border border-line bg-surface p-6 text-ink"
          >
            <h2 id="audio-notice-title" className="font-display text-lg font-semibold">
              Audio processing notice
            </h2>
            <p className="mt-1 text-xs text-ink-muted">
              Version {AUDIO_PROCESSING_NOTICE_VERSION}
            </p>
            <div className="mt-4 flex flex-col gap-3 text-sm text-ink-soft">
              {AUDIO_PROCESSING_NOTICE.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
            </div>
            <button
              type="button"
              ref={closeButtonRef}
              onClick={() => setNoticeOpen(false)}
              className="mt-6 h-10 rounded-full border border-line px-5 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
            >
              Close
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
