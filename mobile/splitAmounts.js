// Exact currency arithmetic
function units(value) {
    const s = String(value ?? "").trim();

    if (!/^\d{1,12}(\.\d{1,2})?$/.test(s))
        throw Error("Enter positive values with up to 2 decimals.");

    const [whole, fraction = ""] = s.split(".");
    const n = Number(whole) * 100 +
        Number(fraction.padEnd(2, "0"));

    if (!Number.isSafeInteger(n) || n <= 0)
        throw Error("Each share must be positive.");

    return n;
}

function splitAmounts(total, count, method, values) {
    if (!Number.isSafeInteger(total) ||
        count < 1 || count > 51 || total < count)
        throw Error("Invalid total or too many participants.");

    if (method === "equal") {
        return Array.from(
            {length: count},
            (_, i) => Math.floor(total / count) +
                Number(i < total % count)
        );
    }

    if (!["amount", "percent"].includes(method) ||
        !Array.isArray(values) ||
        values.length !== count)
        throw Error("Enter every participant's share.");

    const numbers = values.map(units);

    if (method === "amount") {
        if (numbers.reduce((a, b) => a + b, 0) !== total)
            throw Error("Amounts must add up to the payment total.");

        return numbers;
    }

    if (numbers.reduce((a, b) => a + b, 0) !== 10000)
        throw Error("Percentages must add up to 100%.");

    const products = numbers.map(
        n => BigInt(n) * BigInt(total)
    );

    const amounts = products.map(
        p => Number(p / 10000n)
    );

    let left = total - amounts.reduce((a, b) => a + b, 0);

    const order = products.map((p, i) => ({
        i,
        rem: Number(p % 10000n)
    })).sort((a, b) => b.rem - a.rem || a.i - b.i);

    for (let i = 0; i < left; i++)
        amounts[order[i].i]++;

    if (amounts.some(n => n < 1))
        throw Error("Every share must be at least ₹0.01.");

    return amounts;
}

module.exports = { splitAmounts };
