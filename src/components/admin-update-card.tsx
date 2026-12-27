"use client";

import { useEffect, useState, type ReactNode } from "react";
import { CheckCircle2, CircleX, Database, RefreshCw } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button, Panel, Select, Skeleton, Switch } from "@/design-system";
import type { SystemItem } from "@/lib/system/types";
import {
	SETUP_ROWS,
	applyDatabaseMigrations,
	getApplicationUpdateStatus,
	getMigrationStatus,
	saveUpdateSettings,
	triggerApplicationUpdate,
} from "./admin-update-card-utils";
import type { MigrationStatusResponse, UpdateStatusResponse, UpdateWorkflowResponse } from "./admin-update-card-types";

/** One row: the name on top, an optional description under it, and the action or a coloured status icon on the right. */
export function Row({ title, description, children }: { title: ReactNode; description?: ReactNode; children?: ReactNode }) {
	return (
		<div className="flex items-center gap-3 px-6 py-4 text-sm">
			<div className="min-w-0 flex-1">
				<div className="text-fg">{title}</div>
				{description && <p className="text-xs text-fg-muted">{description}</p>}
			</div>
			{children}
		</div>
	);
}

/** A labelled block of rows. */
export function UpdateSection({ label, children }: { label: string; children: ReactNode }) {
	return (
		<section className="space-y-2">
			<h2 className="text-sm font-medium text-fg">{label}</h2>
			<Panel padding="none" className="divide-y divide-line-subtle overflow-hidden">{children}</Panel>
		</section>
	);
}

function Status({ ok, label }: { ok: boolean; label: string }) {
	const Icon = ok ? CheckCircle2 : CircleX;
	return <span role="img" aria-label={label} title={label} className="shrink-0"><Icon aria-hidden="true" className={ok ? "h-4 w-4 text-success" : "h-4 w-4 text-danger"} /></span>;
}

/**
 * Two blocks: what is missing from the setup (environment settings, plus any failed `checks` passed in), then
 * update settings, the new version and the database migration.
 */
export function AdminUpdateCard({ checks = [] }: { checks?: SystemItem["checks"] }) {
	const { t } = useLanguage();
	const [status, setStatus] = useState<UpdateStatusResponse>();
	const [result, setResult] = useState<UpdateWorkflowResponse>();
	const [error, setError] = useState("");
	const [migrationError, setMigrationError] = useState("");
	const [migrationStatus, setMigrationStatus] = useState<MigrationStatusResponse>();
	const [isChecking, setIsChecking] = useState(true);
	const [isCheckingMigrations, setIsCheckingMigrations] = useState(true);
	const [isPending, setIsPending] = useState(false);
	const [isMigrating, setIsMigrating] = useState(false);

	useEffect(() => {
		let isActive = true;

		getApplicationUpdateStatus()
			.then((updateStatus) => {
				if (isActive) setStatus(updateStatus);
			})
			.catch((statusError) => {
				if (isActive) {
					setError(statusError instanceof Error ? statusError.message : t("update.checkFailed"));
				}
			})
			.finally(() => {
				if (isActive) setIsChecking(false);
			});

		getMigrationStatus()
			.then((databaseStatus) => {
				if (isActive) setMigrationStatus(databaseStatus);
			})
			.catch((statusError) => {
				if (isActive) {
					setMigrationError(statusError instanceof Error ? statusError.message : t("update.migrationCheckFailed"));
				}
			})
			.finally(() => {
				if (isActive) setIsCheckingMigrations(false);
			});

		return () => {
			isActive = false;
		};
	}, []);

	async function handleUpdate() {
		setError("");
		setResult(undefined);
		setIsPending(true);

		try {
			setResult(await triggerApplicationUpdate());
		} catch (updateError) {
			setError(updateError instanceof Error ? updateError.message : t("update.startFailed"));
		} finally {
			setIsPending(false);
		}
	}

	async function handleSettings(values: { autoUpdate?: boolean; channel?: "release" | "commit" }) {
		setError("");
		try {
			await saveUpdateSettings(values);
			setStatus((current) => (current ? { ...current, ...(values.autoUpdate !== undefined && { autoUpdate: values.autoUpdate }), ...(values.channel && { channel: values.channel }) } : current));
			if (values.channel) {
				setIsChecking(true);
				setStatus(await getApplicationUpdateStatus());
			}
		} catch (toggleError) {
			setError(toggleError instanceof Error ? toggleError.message : t("update.autoUpdateFailed"));
		} finally {
			setIsChecking(false);
		}
	}

	async function handleMigrate() {
		setMigrationError("");
		setIsMigrating(true);
		try {
			setMigrationStatus(await applyDatabaseMigrations());
		} catch (migrationFailure) {
			setMigrationError(
				migrationFailure instanceof Error ? migrationFailure.message : t("update.migrateFailed"),
			);
		} finally {
			setIsMigrating(false);
		}
	}

	const configuration = status?.configuration ?? [];
	// The database migration has its own row in the block below.
	const problems = checks.filter((check) => check.status !== "ok" && check.id !== "migrations");
	const showSetup = configuration.length > 0 || problems.length > 0 || (!!status && !configuration.length);

	return (
		<div className="space-y-6">
			{showSetup && (
				<UpdateSection label={t("update.variables")}>
					{!!status && !configuration.length && <Row title={t("update.selfHosted")} />}
					{configuration.map((item) => (
						<Row key={item.name} title={<code className="text-xs font-medium">{item.name}</code>} description={SETUP_ROWS[item.name]?.description}>
							<Status ok={item.configured} label={item.configured ? t("update.configured") : t("update.missing")} />
						</Row>
					))}
					{problems.map((check) => (
						<Row key={check.id} title={SETUP_ROWS[check.id]?.name ? <code className="text-xs font-medium">{SETUP_ROWS[check.id].name}</code> : check.title} description={SETUP_ROWS[check.id]?.description ?? check.message}>
							<Status ok={false} label={t("update.missing")} />
						</Row>
					))}
				</UpdateSection>
			)}

			<UpdateSection label={t("update.migrations")}>
				{isChecking && <Row title={<Skeleton className="h-4 w-44" />} />}

				{!isChecking && configuration.length > 0 && status && (
					<>
						<Row title={t("update.autoUpdate")} description={t("update.autoUpdateHint")}>
							<Switch size="sm" checked={!!status.autoUpdate} onCheckedChange={(enabled) => handleSettings({ autoUpdate: enabled })} aria-label={t("update.autoUpdate")} />
						</Row>
						<Row title={t("update.channel")}>
							<Select plain aria-label={t("update.channel")} value={status.channel ?? "release"} onChange={(event) => handleSettings({ channel: event.target.value as "release" | "commit" })}>
								<option value="release">{t("update.channelRelease")}</option>
								<option value="commit">{t("update.channelCommit")}</option>
							</Select>
						</Row>
					</>
				)}

				{!isChecking && status?.configured && (
					<Row
						title={status.available && status.channel === "commit"
							? t("update.availableCommits", { count: status.commitsBehind ?? 0, target: status.targetVersion })
							: status.available
							? t("update.available", { target: status.targetVersion, current: status.currentVersion })
							: t("update.upToDate", { current: status.currentVersion })}
					>
						{status.available ? (
							<Button size="sm" variant="outline" className="shrink-0 text-sm" onClick={handleUpdate} disabled={isPending}>
								<RefreshCw className={`h-4 w-4 ${isPending ? "animate-spin" : ""}`} />
								{isPending ? t("update.starting") : t("update.updateButton")}
							</Button>
						) : <Status ok label={t("update.upToDate", { current: status.currentVersion })} />}
					</Row>
				)}

				{isCheckingMigrations && <Row title={<Skeleton className="h-4 w-44" />} />}

				{!isCheckingMigrations && !!migrationStatus?.pending.length && !migrationStatus.unknown.length && (
					<Row title={t("update.pendingMigrations", { count: migrationStatus.pending.length })}>
						<Button size="sm" variant="outline" className="shrink-0 text-sm" onClick={handleMigrate} disabled={isMigrating}>
							<Database className={`h-4 w-4 text-warning ${isMigrating ? "animate-pulse" : ""}`} />
							{isMigrating ? t("update.updatingDatabase") : t("update.updateDatabase")}
						</Button>
					</Row>
				)}

				{!isCheckingMigrations && !!migrationStatus?.unknown.length && (
					<Row title={t("update.deployMatching")}><Status ok={false} label={t("update.deployMatching")} /></Row>
				)}

				{!isCheckingMigrations && migrationStatus?.ready && (
					<Row title={t("update.databaseUpToDate")}><Status ok label={t("update.databaseUpToDate")} /></Row>
				)}

				{result?.ok && (
					<Row
						title={t("update.started", { repo: result.repository, ref: result.ref })}
						description={result.runUrl && (
							<a className="font-medium underline" href={result.runUrl} target="_blank" rel="noreferrer">
								{t("update.viewWorkflow")}
								<span className="sr-only"> ({t("common.opensInNewTab")})</span>
							</a>
						)}
					/>
				)}
				{error && <p role="alert" className="px-6 py-4 text-sm text-danger">{error}</p>}
				{migrationError && <p role="alert" className="px-6 py-4 text-sm text-danger">{migrationError}</p>}
			</UpdateSection>
		</div>
	);
}
