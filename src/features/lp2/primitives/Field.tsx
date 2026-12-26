"use client";

import { createContext, useContext, useId, type ComponentPropsWithRef, type ReactNode } from "react";
import { cx, describedBy } from "./a11y";

type FieldState = { id: string; describedBy?: string; invalid: boolean; required: boolean; disabled: boolean };
const FieldContext = createContext<FieldState | null>(null);

/** The ids a field's hint and error get, and the aria-describedby that links them (error first, then hint). */
export function fieldIds(id: string, { hint, error }: { hint?: ReactNode; error?: ReactNode }) {
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  return { hintId, errorId, describedBy: describedBy(errorId, hintId) };
}

export type FieldProps = {
  /** The control's id; generated when omitted. */
  id?: string;
  label: ReactNode;
  /** Persistent help (format, units). Placed above the control so autofill popups do not cover it. */
  hint?: ReactNode;
  /** The validation message. Sets aria-invalid on the control; shown with the 「!」 mark, never color alone. */
  error?: ReactNode;
  /** Adds 「（必須）」 to the label and `required` to the control. */
  required?: boolean;
  disabled?: boolean;
  className?: string;
  /** One Input, Select or Textarea from this module (they read the field's id and state). */
  children: ReactNode;
};

/**
 * A labelled form field: <label for>, an optional hint and an error, linked to the control through aria-describedby and
 * aria-invalid. Show the error after submit or blur, not on every keystroke (modern-web-guidance: forms).
 */
export function Field({ id, label, hint, error, required = false, disabled = false, className, children }: FieldProps) {
  const generated = useId();
  const controlId = id ?? `lp2-field-${generated}`;
  const ids = fieldIds(controlId, { hint, error });
  const state: FieldState = { id: controlId, describedBy: ids.describedBy, invalid: Boolean(error), required, disabled };
  return (
    <div className={cx("lp2-field", className)} data-invalid={error ? "" : undefined} data-disabled={disabled ? "" : undefined}>
      <label htmlFor={controlId}>
        {label}
        {required && <span className="lp2-required">（必須）</span>}
      </label>
      {hint && <p id={ids.hintId} className="lp2-hint">{hint}</p>}
      <FieldContext.Provider value={state}>{children}</FieldContext.Provider>
      {error && <p id={ids.errorId} className="lp2-error" role="alert">{error}</p>}
    </div>
  );
}

type ControlProps = { id?: string; required?: boolean; disabled?: boolean; "aria-describedby"?: string; "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling" };

/** Merges the enclosing Field's id and state into a control's own props; the control's explicit values win. */
function useFieldControl(props: ControlProps) {
  const field = useContext(FieldContext);
  const invalid = Boolean(field?.invalid) || props["aria-invalid"] === true || props["aria-invalid"] === "true";
  return {
    id: props.id ?? field?.id,
    required: props.required ?? (field?.required || undefined),
    disabled: props.disabled ?? (field?.disabled || undefined),
    "aria-describedby": describedBy(field?.describedBy, props["aria-describedby"]),
    "aria-invalid": invalid || undefined,
  };
}

export function Input({ className, type = "text", ...props }: ComponentPropsWithRef<"input">) {
  const control = useFieldControl(props);
  return <input {...props} {...control} type={type} className={cx("lp2-control", className)} />;
}

export function Select({ className, ...props }: ComponentPropsWithRef<"select">) {
  const control = useFieldControl(props);
  return <select {...props} {...control} className={cx("lp2-control", className)} />;
}

export function Textarea({ className, ...props }: ComponentPropsWithRef<"textarea">) {
  const control = useFieldControl(props);
  return <textarea {...props} {...control} className={cx("lp2-control", className)} />;
}
