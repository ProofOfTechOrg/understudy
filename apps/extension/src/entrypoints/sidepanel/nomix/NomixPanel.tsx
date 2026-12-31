import type { ReactElement } from "react";
import type { PanelMsg, ProfileBlockReason, StateMsg } from "../../../messaging";
import { deriveHostStatus, LogBook } from "../App";
import type { HostStatus } from "../App";
import { useBackgroundPort } from "./background-port";

type Tone = "ok" | "run" | "idle" | "wait";
type Confirmation = NonNullable<StateMsg["pairingConfirmation"]>;

const STATUS_TONE: Record<HostStatus, Tone> = {
  Connected: "ok",
  Connecting: "run",
  Paused: "idle",
  "Not paired": "idle",
  "Needs attention": "wait",
};

const STATUS_COPY: Record<HostStatus, string> = {
  "Not paired": "Nomix cannot use this browser until you pair it.",
  Connecting: "This browser is paired and is connecting to Nomix.",
  Connected: "Ready for browser checks. Your team or Nomix can start them for your team’s cases, also when nobody is at the computer.",
  Paused: "Browser checks are paused. Open a new pairing link to resume them.",
  "Needs attention": "Nomix could not authorize this browser. Pair it again.",
};

const REJECTED = "Nomix did not accept this browser’s credential. Pair it again with a new link.";
const BLOCK_REASON_COPY: Record<ProfileBlockReason, string> = {
  ticket_rejected: REJECTED,
  invalid_ticket: REJECTED,
  replaced: "Another browser took over this pairing. Pair this one again with a new link.",
  terminal_close: "Nomix ended this browser’s pairing. Pair it again with a new link.",
  credential_revoked: "This browser’s profile was revoked in Nomix. Pair it again with a new link.",
};

export function NomixPanel(): ReactElement {
  const { state, send } = useBackgroundPort();
  const status = deriveHostStatus(state);
  const canStop =
    state !== null &&
    (state.profileConfig?.unattendedEnabled === true || state.controlledTabs > 0);
  const isLoading = state === null;
  const isPaired = state !== null && state.profileConfig !== null;
  const confirmation = state?.pairingConfirmation;
  const blockReason = state?.profileStatusReason;

  const stop = (): void => {
    const confirmed = window.confirm(
      "Stop browser checks? Any check running now will end. To resume, open a new pairing link.",
    );
    if (confirmed) send({ type: "stopAll" });
  };

  return (
    <main className="panel">
      <header className="masthead">
        <LogoTile />
        <h1>{__NOMIX_PANEL__.name}</h1>
        <span
          className={`pill pill-${isLoading ? "idle" : STATUS_TONE[status]}`}
          role="status"
          aria-live="polite"
        >
          {isLoading ? "Loading" : status}
        </span>
      </header>

      {isLoading ? (
        <section className="card loading-card">
          <span className="spinner" aria-hidden="true" />
          <p>Loading this browser’s status…</p>
        </section>
      ) : (
        <>
          {confirmation === undefined ? null : (
            <ConfirmationCard key={confirmation.id} confirmation={confirmation} send={send} />
          )}

          <section className="card" aria-labelledby="pair-title">
            <h2 id="pair-title">{isPaired ? "Pairing" : "Pair a browser"}</h2>
            <p className="card-sub">
              {isPaired
                ? "To renew this browser’s pairing, create a new link in Nomix and open it here."
                : "Create a link in Nomix, then open it in the Chrome profile you want to pair."}
            </p>
            <a
              className={`button ${isPaired ? "button-secondary" : "button-primary"}`}
              href={__NOMIX_PANEL__.pairingPageUrl}
              target="_blank"
              rel="noreferrer"
            >
              {isPaired ? "Manage browser profiles" : "Create pairing link"}
            </a>
            <PairingNotice state={state} status={status} />
          </section>

          <section className="card" aria-labelledby="browser-title">
            <h2 id="browser-title">This browser</h2>
            {blockReason === undefined ? (
              <p className="card-sub">{STATUS_COPY[status]}</p>
            ) : (
              <p className="notice notice-wait">{BLOCK_REASON_COPY[blockReason]}</p>
            )}
            {state.profileConfig === null ? null : (
              <dl className="facts">
                <div>
                  <dt>Connects to</dt>
                  <dd>{new URL(state.profileConfig.serviceOrigin).host}</dd>
                </div>
                <div>
                  <dt>Tabs in use</dt>
                  <dd>{state.controlledTabs} of 2</dd>
                </div>
              </dl>
            )}
            {isPaired || canStop ? (
              <button
                className="button button-danger"
                type="button"
                onClick={stop}
                disabled={!canStop || state.pairing?.phase === "pairing"}
              >
                Stop browser checks
              </button>
            ) : null}
          </section>
        </>
      )}

      <LogBook logs={state?.logs ?? []} />

      <footer className="panel-footer">
        <a href={__NOMIX_PANEL__.privacyUrl} target="_blank" rel="noreferrer">
          Privacy
        </a>
        <a href={__NOMIX_PANEL__.supportUrl} target="_blank" rel="noreferrer">
          Support
        </a>
      </footer>
    </main>
  );
}

function ConfirmationCard({
  confirmation,
  send,
}: {
  confirmation: Confirmation;
  send: (message: PanelMsg) => void;
}): ReactElement {
  return (
    <section className="card confirmation-card" aria-labelledby="confirmation-title">
      <h2 id="confirmation-title" role="status">
        Pair this browser with Nomix?
      </h2>
      <p>
        <strong>{confirmation.serviceHost}</strong> will be able to open and control its own
        window in this Chrome profile.
        {confirmation.replacesHost === null
          ? null
          : " This replaces the pairing this browser has now."}
      </p>
      <p>Confirm only if you or your Nomix administrator created this link just now.</p>
      <div className="actions">
        <button
          className="button button-primary"
          type="button"
          onClick={() => send({ type: "confirmPairing", confirmationId: confirmation.id })}
        >
          Confirm pairing
        </button>
        <button
          className="button button-secondary"
          type="button"
          onClick={() => send({ type: "cancelPairing", confirmationId: confirmation.id })}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}

function PairingNotice({
  state,
  status,
}: {
  state: StateMsg;
  status: HostStatus;
}): ReactElement | null {
  const pairing = state.pairing;
  let message: string;
  let tone: "run" | "bad" = "run";
  if (pairing?.phase === "pairing") {
    message = "Pairing this browser…";
  } else if (pairing?.phase === "error") {
    message = pairing.message ?? "The browser could not be paired. Create a new pairing link.";
    tone = "bad";
  } else if (pairing?.closingPreviousSessions) {
    message = "Pairing saved. Closing the sessions of the previous pairing…";
  } else if (pairing?.phase === "success" && status === "Connecting") {
    message = "Pairing complete. Connecting to Nomix…";
  } else {
    return null;
  }
  return (
    <p className={`notice notice-${tone}`} role="status" aria-live="polite">
      {message}
    </p>
  );
}

function LogoTile(): ReactElement {
  return (
    <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#0877c4" />
      <path
        d="M11 22.5v-13l10 13v-13"
        fill="none"
        stroke="#fff"
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
