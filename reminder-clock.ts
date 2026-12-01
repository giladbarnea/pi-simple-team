import type { Component, TUI } from "@earendil-works/pi-tui";

const MINUTE_MILLISECONDS = 60_000;

/** The empty widget receives Pi's mode-aware TUI and cancels any pending frame when removed. */
export class ReminderRedrawClock {
	private tui?: Pick<TUI, "mode" | "requestRender">;
	private frame?: ReturnType<typeof setTimeout>;
	private frameAt = Infinity;
	private lastFrameAt = -Infinity;
	private lastCadenceFrameAt = -Infinity;

	get fullscreen(): boolean {
		return this.tui?.mode === "fullscreen";
	}

	private clearFrame(): void {
		clearTimeout(this.frame);
		this.frame = undefined;
		this.frameAt = Infinity;
	}

	repaint(): void {
		this.clearFrame();
		this.tui?.requestRender();
	}

	readonly widget = (tui: Pick<TUI, "mode" | "requestRender">): Component & { dispose(): void } => {
		this.tui = tui;
		return {
			render: () => [],
			invalidate: () => undefined,
			dispose: () => {
				this.clearFrame();
				this.lastFrameAt = -Infinity;
				this.lastCadenceFrameAt = -Infinity;
				this.tui = undefined;
			},
		};
	};

	requestAt(changeAt: number, now: number, resolution?: number): void {
		// Day changes and the final dated-only frame do not move the regular cadence.
		const cadenceFloor = resolution === undefined ? -Infinity : this.lastCadenceFrameAt + resolution;
		const frameAt = Math.max(changeAt, this.lastFrameAt + MINUTE_MILLISECONDS, cadenceFloor);
		if (frameAt >= this.frameAt) return;
		clearTimeout(this.frame);
		this.frameAt = frameAt;
		this.frame = setTimeout(() => {
			this.frameAt = Infinity;
			this.frame = undefined;
			this.lastFrameAt = frameAt;
			if (resolution !== undefined) this.lastCadenceFrameAt = frameAt;
			if (this.fullscreen) this.tui?.requestRender();
		}, frameAt - now);
	}
}
