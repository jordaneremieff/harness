function klLower(x: number, limit: number): number {
	if (x === 0) return 0;
	if (x === 1) return Math.exp(-limit);
	let outside = 0;
	let inside = x;
	const logX = Math.log(x);
	const logRest = Math.log1p(-x);
	for (let i = 0; i < 48; i++) {
		const p = (outside + inside) / 2;
		const divergence = x * (logX - Math.log(p)) + (1 - x) * (logRest - Math.log1p(-p));
		if (divergence > limit) outside = p;
		else inside = p;
	}
	return outside;
}

/**
 * Invert the two Chernoff tails for the average mean of independent [0, 1] observations.
 * The exponential chord bounds each moment by a Bernoulli moment. Concavity of the log
 * moment combines heterogeneous means without an identically distributed assumption.
 * Supply the lowest and highest possible sample means when observations are missing.
 */
export function boundedMeanInterval(
	n: number,
	lowObserved: number,
	highObserved: number,
	alpha: number,
): [number, number] {
	if (n === 0) return [0, 1];
	if (
		!Number.isSafeInteger(n) ||
		n < 1 ||
		!(lowObserved >= 0 && lowObserved <= highObserved && highObserved <= 1) ||
		!(alpha > 0 && alpha < 1)
	)
		throw new Error("Invalid bounded-mean interval inputs");
	const limit = (Math.LN2 - Math.log(alpha)) / n;
	const upper = highObserved === 0 ? -Math.expm1(-limit) : 1 - klLower(1 - highObserved, limit);
	return [klLower(lowObserved, limit), upper];
}
