"use client";

import React from "react";
import { Popover } from "@patternfly/react-core";
import OutlinedQuestionCircleIcon from "@patternfly/react-icons/dist/esm/icons/outlined-question-circle-icon";
import styles from "./FieldHelp.module.css";

interface FieldHelpProps {
  /** Visible field label, used for the accessible trigger name. */
  label: string;
  /** Explanation shown inside the popover. */
  body: React.ReactNode;
  /** Optional popover heading; defaults to the field label. */
  title?: string;
  /** Portal target for controls inside clipped or transformed containers. */
  appendTo?: HTMLElement | ((ref?: HTMLElement) => HTMLElement) | "inline";
}

/**
 * A "?" popover beside a field label.
 *
 * Use this for field-specific help (defaults, ranges, formulas, computed
 * basis). Use `Term` for reusable glossary vocabulary. Explanatory text
 * belongs here, not in a persistent paragraph below the control.
 */
export function FieldHelp({ label, body, title, appendTo }: FieldHelpProps) {
  return (
    <Popover
      headerContent={title ?? label}
      bodyContent={<div className="gc-body">{body}</div>}
      position="auto"
      maxWidth="360px"
      appendTo={appendTo}
    >
      <button type="button" className={styles.trigger} aria-label={`Help for ${label}`}>
        <OutlinedQuestionCircleIcon className={styles.icon} />
      </button>
    </Popover>
  );
}
