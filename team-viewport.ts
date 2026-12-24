import { getKeybindings } from "@earendil-works/pi-tui";

export interface ZoomTarget {
	sequence: number;
	part: "row" | "input" | "output" | "sent" | "received" | "brief";
}

export interface ZoomBlock {
	target?: ZoomTarget;
	height: number;
	draw(start: number, end: number, selected: boolean): string[];
}

interface PositionedBlock extends ZoomBlock {
	start: number;
}

function sameTarget(left: ZoomTarget | undefined, right: ZoomTarget | undefined): boolean {
	return left !== undefined && left.sequence === right?.sequence && left.part === right.part;
}

export class ZoomViewport {
	private blocks: PositionedBlock[] = [];
	private targets: PositionedBlock[] = [];
	private newest?: ZoomTarget;
	private offset = 0;
	private height = 0;
	private totalHeight = 0;
	private detached = false;
	selected?: ZoomTarget;

	/** A feed starts at its newest row and follows it. A list starts at its first row. */
	constructor(private readonly kind: "feed" | "list") {}

	/** Moves the selection or scrolls. Returns false for any other key. */
	handleInput(data: string): boolean {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.up")) this.move(-1);
		else if (keys.matches(data, "tui.select.down")) this.move(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.page(-1);
		else if (keys.matches(data, "tui.select.pageDown")) this.page(1);
		else return false;
		return true;
	}

	setBlocks(blocks: ZoomBlock[], height: number): void {
		const followed = this.kind === "feed" && (!this.selected || sameTarget(this.selected, this.newest));
		const previous = this.blocks.findLast((block) => block.target && block.start <= this.offset);
		let position = 0;
		this.blocks = blocks.map((block) => {
			const start = position;
			position += block.height;
			return { ...block, start };
		});
		this.height = height;
		this.totalHeight = position;
		this.targets = this.blocks.filter((block) => block.target);
		const newest = this.kind === "feed" ? this.targets.findLast((block) => block.target!.part === "row")?.target : undefined;
		const anchor = previous && this.find(previous.target);
		if (anchor) this.offset += anchor.start - previous.start;
		else if (previous) this.offset = 0;
		if (followed && !sameTarget(this.newest, newest)) {
			this.selected = newest;
			if (!this.detached) this.offset = this.maximumOffset;
		}
		this.newest = newest;
		if (!this.find(this.selected)) {
			const sequence = this.selected?.sequence;
			this.selected = sequence === undefined ? newest ?? this.targets[0]?.target : (
				this.targets.find((block) => block.target!.sequence >= sequence) ?? this.targets.at(-1)
			)?.target;
		}
		this.offset = this.clamp(this.offset);
		if (!this.detached) this.reveal();
	}

	private move(delta: number): void {
		const current = this.targets.findIndex((block) => sameTarget(this.selected, block.target));
		const next = Math.max(0, Math.min(this.targets.length - 1, current + delta));
		this.selected = this.targets[next]?.target;
		this.reveal();
	}

	select(target: ZoomTarget, first: ZoomTarget, last: ZoomTarget): void {
		this.selected = target;
		const start = this.find(first)?.start;
		const final = this.find(last);
		const end = final && final.start + final.height;
		if (start === undefined || end === undefined || end - start > this.height) return this.reveal(true);
		this.revealRange(start, end);
	}

	/** Shows as many of `rows` as fit, counted from the selected target's first row. */
	revealRows(rows: number): void {
		const start = this.find(this.selected)!.start;
		this.revealRange(start, start + Math.min(rows, this.height));
	}

	reveal(details = false): void {
		this.detached = false;
		const block = this.find(this.selected);
		if (!block || this.height <= 0) return;
		const end = block.start + Math.min(this.height, block.height, details ? Infinity : 2);
		this.revealRange(block.start, end);
	}

	private revealRange(start: number, end: number): void {
		this.detached = false;
		this.offset = this.clamp(Math.min(start, Math.max(this.offset, end - this.height)));
	}

	scroll(delta: number): void {
		this.offset = this.clamp(this.offset + delta);
		this.detached = !this.atBottom || !sameTarget(this.selected, this.newest);
	}

	private page(direction: number): void {
		this.scroll(direction * Math.max(1, this.height - 1));
	}

	get atBottom(): boolean {
		return this.offset === this.maximumOffset;
	}

	draw(): string[] {
		const lines: string[] = [];
		const end = this.offset + this.height;
		for (const block of this.blocks) {
			if (block.start >= end) break;
			const start = Math.max(0, this.offset - block.start);
			const stop = Math.min(block.height, end - block.start);
			if (start < stop) lines.push(...block.draw(start, stop, sameTarget(this.selected, block.target)));
		}
		return lines;
	}

	private find(target: ZoomTarget | undefined): PositionedBlock | undefined {
		return this.targets.find((block) => sameTarget(target, block.target));
	}

	private get maximumOffset(): number {
		return Math.max(0, this.totalHeight - this.height);
	}

	private clamp(offset: number): number {
		return Math.min(this.maximumOffset, Math.max(0, offset));
	}
}
