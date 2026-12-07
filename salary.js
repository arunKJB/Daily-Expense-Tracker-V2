/* ============================================================
   SALARY.JS
   Month-on-month salary + where it goes + correct balance.

   BALANCE RULE (per month):
       Available = Salary + Bonus/other income + Balance brought forward
       Balance   = Available - Daily expenses - Bills & EMI - Savings
   Bills ticked "Already in daily expenses" are NOT deducted again.
   "Balance brought forward" = last month's Balance (switch it off
   with the toggle if you want every month to start from zero).
   The chain starts from the FIRST month in which you enter a salary.

   Tables: salary_months, salary_outflows (see salary-setup.sql)
           expenses (your daily expenses, read automatically)
   Load order: config.js -> common.js -> auth.js -> salary.js
============================================================ */

const OUT_CATEGORIES = [
    "Rent", "EMI / Loan", "Electricity / Water", "Mobile / Internet", "Groceries",
    "Insurance", "Education", "Medical", "Family Support", "Travel",
    "Savings", "Investment", "Other"
];
const SAVING_CATS = ["Savings", "Investment"];   // counted as "saved", not "spent"

const CAT_ICON = {
    "Rent": "fa-house", "EMI / Loan": "fa-building-columns", "Electricity / Water": "fa-bolt",
    "Mobile / Internet": "fa-wifi", "Groceries": "fa-basket-shopping", "Insurance": "fa-shield-heart",
    "Education": "fa-graduation-cap", "Medical": "fa-kit-medical", "Family Support": "fa-people-roof",
    "Travel": "fa-plane", "Savings": "fa-piggy-bank", "Investment": "fa-arrow-trend-up", "Other": "fa-receipt"
};
const CAT_COLORS = ["#ef4444", "#f97316", "#eab308", "#84cc16", "#14b8a6", "#06b6d4", "#6366f1", "#a855f7", "#ec4899", "#64748b"];
const CARRY_KEY = "salary_carry_forward";

let curMonth = ymKey(new Date());
let salaryRows = {};      // { "2026-12": row }
let outByMonth = {};      // { "2026-12": [rows] }
let dailyByMonth = {};    // { "2026-12": total of daily expenses }
let calc = {};            // { "2026-12": full numbers incl. carry forward }
let editingId = null;
let span = 6;
let masked = false;
let useCarry = true;

/* ---------- helpers ---------- */
function ymKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
function shiftMonth(k, n) { const [y, m] = k.split("-").map(Number); return ymKey(new Date(y, m - 1 + n, 1)); }
function monthLabel(k) { const [y, m] = k.split("-").map(Number); return new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" }); }
function monthShort(k) { const [y, m] = k.split("-").map(Number); return new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "short" }); }
function monthBounds(k) { const [y, m] = k.split("-").map(Number); return { first: `${k}-01`, last: ymd(new Date(y, m, 0)) }; }
const num = (v) => Number(v || 0);
const mv = (n) => masked ? "₹ ••••••" : money(n);
const mvSigned = (n) => (n < 0 ? "-" : "") + mv(Math.abs(n));
const pctOf = (a, b) => b > 0 ? (a / b) * 100 : 0;
const r2 = (n) => Math.round(n * 100) / 100;

/* ============================================================
   START
============================================================ */
document.addEventListener("DOMContentLoaded", async () => {
    await window.authReady;                         // login check (auth.js)

    try { useCarry = localStorage.getItem(CARRY_KEY) !== "0"; } catch (e) { useCarry = true; }
    $("carryToggle").checked = useCarry;

    fillSelect($("outCategory"), OUT_CATEGORIES, null);
    $("monthPicker").value = curMonth;

    bindEvents();
    await loadAll();
});

function bindEvents() {
    $("prevMonthBtn").addEventListener("click", () => gotoMonth(shiftMonth(curMonth, -1)));
    $("nextMonthBtn").addEventListener("click", () => gotoMonth(shiftMonth(curMonth, 1)));
    $("monthPicker").addEventListener("change", (e) => { if (e.target.value) gotoMonth(e.target.value); });

    $("hideBtn").addEventListener("click", () => {
        masked = !masked;
        $("hideIcon").className = masked ? "fa-regular fa-eye-slash" : "fa-regular fa-eye";
        render();
    });

    $("carryToggle").addEventListener("change", (e) => {
        useCarry = e.target.checked;
        try { localStorage.setItem(CARRY_KEY, useCarry ? "1" : "0"); } catch (err) { /* ignore */ }
        render();
    });

    $("salaryForm").addEventListener("submit", (e) => { e.preventDefault(); saveSalary(); });
    $("deleteSalaryBtn").addEventListener("click", deleteSalary);
    $("copyPrevBtn").addEventListener("click", copyPrevSalary);

    $("outForm").addEventListener("submit", (e) => { e.preventDefault(); saveOutflow(); });
    $("cancelEditBtn").addEventListener("click", resetOutForm);

    $("spanSeg").addEventListener("click", (e) => {
        const b = e.target.closest("button"); if (!b) return;
        span = Number(b.dataset.span);
        document.querySelectorAll("#spanSeg button").forEach(x => x.classList.toggle("active", x === b));
        drawChart();
    });

    $("outBody").addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-act]"); if (!btn) return;
        const id = Number(btn.dataset.id);
        if (btn.dataset.act === "edit") startEdit(id);
        if (btn.dataset.act === "del") deleteOutflow(id);
    });
    $("outBody").addEventListener("change", (e) => {
        const cb = e.target.closest("input[data-toggle]"); if (!cb) return;
        toggleInDaily(Number(cb.dataset.id), cb.checked, cb);
    });
    $("historyBody").addEventListener("click", (e) => {
        const tr = e.target.closest("tr[data-month]"); if (!tr) return;
        gotoMonth(tr.dataset.month);
        window.scrollTo({ top: 0, behavior: "smooth" });
    });
    $("momChart").addEventListener("click", (e) => {
        const col = e.target.closest(".sal-col[data-month]"); if (col) gotoMonth(col.dataset.month);
    });
}

/* ============================================================
   LOAD DATA
============================================================ */
function looksLikeMissingTable(err) {
    const t = `${err?.code || ""} ${err?.message || ""}`;
    return /42P01|PGRST204|PGRST205|does not exist|schema cache|in_daily/i.test(t);
}

async function loadAll() {
    const uid = currentUser.id;      // only MY rows (even if I am admin)
    try {
        const [sal, out, exp] = await Promise.all([
            fetchAllRows(() => db.from("salary_months").select("*").eq("user_id", uid).order("id")),
            fetchAllRows(() => db.from("salary_outflows").select("*").eq("user_id", uid).order("id")),
            fetchAllRows(() => db.from("expenses").select("id, expense_date, amount").eq("user_id", uid).order("id"))
        ]);

        salaryRows = {};
        sal.forEach(r => { salaryRows[r.month] = r; });

        outByMonth = {};
        out.forEach(r => { (outByMonth[r.month] ||= []).push(r); });

        dailyByMonth = {};
        exp.forEach(r => {
            const k = String(r.expense_date).slice(0, 7);
            dailyByMonth[k] = (dailyByMonth[k] || 0) + num(r.amount);
        });

        $("setupNotice").classList.add("d-none");
    } catch (error) {
        console.error("Salary load error:", error);
        if (looksLikeMissingTable(error)) $("setupNotice").classList.remove("d-none");
        else showError(error.message || "Unable to load salary data.");
    }
    gotoMonth(curMonth, true);
}

/* ============================================================
   MONTH NAVIGATION
============================================================ */
function gotoMonth(k, force = false) {
    if (!force && k === curMonth) return;
    curMonth = k;
    $("monthPicker").value = k;
    $("salMonthName").textContent = monthLabel(k);
    resetOutForm();
    fillSalaryForm();
    render();
}

function fillSalaryForm() {
    const r = salaryRows[curMonth];
    $("salaryAmount").value = r ? num(r.salary) || "" : "";
    $("otherIncome").value = r ? num(r.other_income) || "" : "";
    $("salaryNote").value = r?.note || "";
    $("deleteSalaryBtn").classList.toggle("d-none", !r);
    $("saveSalaryBtn").innerHTML = r
        ? '<i class="fa-solid fa-floppy-disk me-1"></i> Update salary'
        : '<i class="fa-solid fa-floppy-disk me-1"></i> Save salary';
    const prev = salaryRows[shiftMonth(curMonth, -1)];
    $("copyPrevBtn").style.display = (!r && prev) ? "" : "none";
}

/* ============================================================
   CALCULATIONS  (the heart of the page)
============================================================ */
function baseStats(k) {
    const rec = salaryRows[k];
    const salary = num(rec?.salary), other = num(rec?.other_income);
    const income = salary + other;
    const daily = dailyByMonth[k] || 0;
    let bills = 0, saved = 0, inDaily = 0;
    (outByMonth[k] || []).forEach(o => {
        // already part of the daily expenses -> never deduct it a second time
        if (o.in_daily) { inDaily += num(o.amount); return; }
        if (SAVING_CATS.includes(o.category)) saved += num(o.amount); else bills += num(o.amount);
    });
    return { rec, salary, other, income, daily, bills, saved, inDaily, spent: daily + bills };
}

function finish(s, carry) {
    s.carry = carry;
    s.available = r2(s.income + carry);
    s.left = r2(s.available - s.spent - s.saved);
    return s;
}

/* Walks month by month from the first salary month, passing the balance forward. */
function buildCalc() {
    calc = {};
    const salaryKeys = Object.keys(salaryRows).sort();
    if (!salaryKeys.length) return;

    const allKeys = [...salaryKeys, ...Object.keys(outByMonth), ...Object.keys(dailyByMonth), curMonth].sort();
    const start = salaryKeys[0];
    const end = allKeys[allKeys.length - 1];

    let carry = 0, k = start, guard = 0;
    while (k <= end && guard++ < 600) {
        const s = finish(baseStats(k), useCarry ? carry : 0);
        calc[k] = s;
        carry = s.left;
        k = shiftMonth(k, 1);
    }
}

function stats(k) { return calc[k] || finish(baseStats(k), 0); }

/* ============================================================
   RENDER
============================================================ */
function render() {
    buildCalc();
    renderHero();
    renderCalcCard();
    renderBreakdown();
    renderOutTable();
    drawChart();
    renderHistory();
}

function renderHero() {
    const s = stats(curMonth);

    $("stIncome").textContent = mv(s.income);
    $("stDaily").textContent = mv(s.daily);
    $("stBills").textContent = mv(s.bills);
    $("stSaved").textContent = mv(s.saved);

    $("heroLeft").textContent = mvSigned(s.left);
    document.querySelector(".sal-hero").classList.toggle("negative", s.left < 0);

    const used = s.spent + s.saved;
    const usedPct = s.available > 0 ? pctOf(used, s.available) : (used > 0 ? 100 : 0);
    $("heroPct").textContent = Math.round(usedPct) + "%";
    $("heroRing").style.setProperty("--p", Math.min(usedPct, 100));

    if (!s.income && !s.carry) {
        $("heroSub").textContent = "Add your salary for " + monthLabel(curMonth) + " to get started";
    } else if (!s.income) {
        $("heroSub").textContent = `No salary added yet • Brought forward ${mvSigned(s.carry)}`;
    } else if (s.left < 0) {
        $("heroSub").textContent = `You went over by ${mv(-s.left)} (Available ${mv(s.available)})`;
    } else {
        $("heroSub").textContent = `Available ${mv(s.available)} • Spent ${mv(s.spent)} • Saved ${mv(s.saved)}`;
    }

    const base = Math.max(s.available, used, 1);
    const seg = (cls, v) => `<span class="${cls}" style="width:${Math.max(v, 0) / base * 100}%"></span>`;
    $("splitBar").innerHTML =
        seg("s-daily", s.daily) + seg("s-bills", s.bills) + seg("s-saved", s.saved) + seg("s-left", Math.max(s.left, 0));
}

function renderCalcCard() {
    const s = stats(curMonth);
    $("cSalary").textContent = mv(s.salary);
    $("cOther").textContent = mv(s.other);
    $("cCarry").textContent = mvSigned(s.carry);
    $("cCarryRow").style.display = useCarry ? "" : "none";
    $("cAvail").textContent = mvSigned(s.available);
    $("cDaily").textContent = mv(s.daily);
    $("cBills").textContent = mv(s.bills);
    $("cSaved").textContent = mv(s.saved);
    $("cInfoRow").style.display = s.inDaily > 0 ? "" : "none";
    $("cInfo").textContent = mv(s.inDaily);
    $("cLeft").textContent = mvSigned(s.left);
    $("cLeft").closest(".calc-row").classList.toggle("negative", s.left < 0);
}

function renderBreakdown() {
    const s = stats(curMonth);
    const rows = [];
    const dailyOther = Math.max(s.daily - s.inDaily, 0);   // daily expenses minus the bills shown separately below
    if (dailyOther > 0) rows.push({ name: s.inDaily > 0 ? "Other daily expenses" : "Daily expenses", v: dailyOther, icon: "fa-cart-shopping" });

    const byCat = {};
    (outByMonth[curMonth] || []).forEach(o => { byCat[o.category] = (byCat[o.category] || 0) + num(o.amount); });
    Object.entries(byCat).forEach(([name, v]) => rows.push({ name, v, icon: CAT_ICON[name] || "fa-receipt" }));
    rows.sort((a, b) => b.v - a.v);

    if (s.left > 0) rows.push({ name: "Left over", v: s.left, icon: "fa-circle-check", color: "#10b981" });

    const base = Math.max(s.available, s.spent + s.saved, 1);
    $("breakSub").textContent = s.available > 0 ? `Share of ${mv(s.available)} available` : "Add your salary to see the share";

    if (!rows.length) {
        $("breakdown").innerHTML = `<div class="sal-empty"><i class="fa-solid fa-chart-pie"></i>Nothing to show yet for ${esc(monthLabel(curMonth))}.</div>`;
        return;
    }
    $("breakdown").innerHTML = rows.map((r, i) => {
        const color = r.color || CAT_COLORS[i % CAT_COLORS.length];
        return `<div class="brk-row">
            <div class="brk-top"><span><i class="fa-solid ${r.icon} me-2" style="color:${color}"></i>${esc(r.name)}</span>
                <span>${mv(r.v)} <small>(${pctOf(r.v, base).toFixed(1)}%)</small></span></div>
            <div class="brk-track"><div class="brk-fill" style="width:${pctOf(r.v, base)}%;background:${color}"></div></div>
        </div>`;
    }).join("");
}

/* ---------- Bills & savings : TABLE ---------- */
function renderOutTable() {
    const list = (outByMonth[curMonth] || []).slice().sort((a, b) =>
        String(a.paid_on || "9999").localeCompare(String(b.paid_on || "9999")) || a.id - b.id);
    $("outCount").textContent = `${list.length} item${list.length === 1 ? "" : "s"}`;

    const total = list.reduce((t, o) => t + num(o.amount), 0);
    $("outTotal").textContent = mv(total);

    if (!list.length) {
        $("outBody").innerHTML = `<tr><td colspan="7" class="sal-table-empty">No bills or savings added for ${esc(monthLabel(curMonth))}.</td></tr>`;
        return;
    }
    $("outBody").innerHTML = list.map((o, i) => {
        const saving = SAVING_CATS.includes(o.category);
        return `<tr>
            <td>${i + 1}</td>
            <td><div class="t-title">${esc(o.title)}</div>${o.note ? `<div class="t-note">${esc(o.note)}</div>` : ""}</td>
            <td><span class="cat-chip ${saving ? "saving" : ""}"><i class="fa-solid ${CAT_ICON[o.category] || "fa-receipt"}"></i>${esc(o.category)}</span></td>
            <td class="nowrap">${o.paid_on ? fmtDate(o.paid_on) : "-"}</td>
            <td class="text-end amt">${mv(o.amount)}</td>
            <td class="text-center"><input type="checkbox" class="in-daily-cb" data-toggle="1" data-id="${o.id}" ${o.in_daily ? "checked" : ""}
                 title="Tick if this is already part of your daily expenses"></td>
            <td class="text-center nowrap"><span class="acts">
                <button type="button" data-act="edit" data-id="${o.id}" title="Edit"><i class="fa-solid fa-pen"></i></button>
                <button type="button" class="del" data-act="del" data-id="${o.id}" title="Delete"><i class="fa-solid fa-trash-can"></i></button>
            </span></td>
        </tr>`;
    }).join("");
}

async function toggleInDaily(id, checked, box) {
    const list = outByMonth[curMonth] || [];
    const o = list.find(x => x.id === id);
    if (!o) return;
    try {
        const { error } = await db.from("salary_outflows").update({ in_daily: checked })
            .eq("id", id).eq("user_id", currentUser.id);
        if (error) throw error;
        o.in_daily = checked;
        showSuccess(checked ? "Counted inside daily expenses - not deducted again." : "Will be deducted from salary.");
        render();
    } catch (error) {
        console.error(error);
        box.checked = !checked;
        if (looksLikeMissingTable(error)) $("setupNotice").classList.remove("d-none");
        showError(error.message || "Unable to update.");
    }
}

function drawChart() {
    const keys = Array.from({ length: span }, (_, i) => shiftMonth(curMonth, i - (span - 1)));
    const data = keys.map(k => { const s = stats(k); return { k, income: s.income, spent: s.spent + s.saved }; });
    const max = Math.max(...data.map(d => Math.max(d.income, d.spent)), 1);
    const h = (v) => v ? Math.max(v / max * 175, 4) : 3;

    $("momChart").innerHTML = data.map((d, i) => `
        <div class="sal-col ${d.k === curMonth ? "active" : ""}" data-month="${d.k}"
             title="${esc(monthLabel(d.k))}\nIncome: ${money(d.income)}\nSpent: ${money(d.spent)}">
            <div class="sal-bars">
                <div class="sal-bar income" style="height:${h(d.income)}px;animation-delay:${i * 50}ms"></div>
                <div class="sal-bar spent"  style="height:${h(d.spent)}px;animation-delay:${i * 50 + 25}ms"></div>
            </div>
            <div class="sal-label">${monthShort(d.k)}</div>
        </div>`).join("");
}

function renderHistory() {
    const keys = Object.keys(calc).filter(k => {
        const s = calc[k];
        return s.income || s.daily || s.bills || s.saved;
    }).sort().reverse();

    if (!keys.length) {
        $("historyBody").innerHTML = `<tr><td colspan="8" class="text-center text-muted py-4">No salary added yet.</td></tr>`;
        return;
    }
    $("historyBody").innerHTML = keys.map(k => {
        const s = calc[k];
        const p = s.available > 0 ? pctOf(s.spent + s.saved, s.available) : 100;
        const cls = p >= 100 ? "high" : p >= 80 ? "mid" : "low";
        return `<tr class="row-click" data-month="${k}">
            <td data-label="Month"><strong>${esc(monthLabel(k))}</strong>${k === curMonth ? ' <span class="tag">Open</span>' : ""}</td>
            <td data-label="Income">${mv(s.income)}</td>
            <td data-label="Brought forward">${useCarry ? mvSigned(s.carry) : "-"}</td>
            <td data-label="Daily expenses">${mv(s.daily)}</td>
            <td data-label="Bills & EMI">${mv(s.bills)}</td>
            <td data-label="Savings">${mv(s.saved)}</td>
            <td data-label="Balance" class="${s.left < 0 ? "neg" : "pos"}">${mvSigned(s.left)}</td>
            <td data-label="Spent %"><span class="pct-pill ${cls}">${Math.round(p)}%</span></td>
        </tr>`;
    }).join("");
}

/* ============================================================
   SALARY  (save / update / delete)
============================================================ */
async function saveSalary() {
    const salary = num($("salaryAmount").value);
    const other = num($("otherIncome").value);

    if (!(salary > 0)) return showError("Please enter your salary amount.");
    if (other < 0) return showError("Other income cannot be negative.");

    const row = {
        user_id: currentUser.id,
        month: curMonth,
        salary,
        other_income: other,
        note: $("salaryNote").value.trim() || null,
        updated_at: new Date().toISOString()
    };

    const btn = $("saveSalaryBtn");
    setBusy(btn, true, "Saving...");
    try {
        const { data, error } = await db
            .from("salary_months")
            .upsert([row], { onConflict: "user_id,month" })
            .select()
            .single();
        if (error) throw error;

        salaryRows[curMonth] = data;
        showSuccess(`Salary saved for ${monthLabel(curMonth)}.`);
        render();
    } catch (error) {
        console.error("Save salary error:", error);
        if (looksLikeMissingTable(error)) $("setupNotice").classList.remove("d-none");
        showError(error.message || "Unable to save salary.");
    } finally {
        setBusy(btn, false);
        fillSalaryForm();
    }
}

function copyPrevSalary() {
    const prev = salaryRows[shiftMonth(curMonth, -1)];
    if (!prev) return;
    $("salaryAmount").value = num(prev.salary) || "";
    $("otherIncome").value = "";
    $("salaryNote").value = "";
    $("salaryAmount").focus();
    showSuccess("Last month's salary filled. Press Save salary.");
}

async function deleteSalary() {
    const r = salaryRows[curMonth];
    if (!r) return;
    const ok = await confirmDialog(`Delete the salary entry for ${monthLabel(curMonth)}? Bills and savings stay.`, "Delete");
    if (!ok) return;
    try {
        const { error } = await db.from("salary_months").delete().eq("id", r.id).eq("user_id", currentUser.id);
        if (error) throw error;
        delete salaryRows[curMonth];
        showSuccess("Salary entry deleted.");
        fillSalaryForm();
        render();
    } catch (error) {
        console.error(error);
        showError(error.message || "Unable to delete.");
    }
}

/* ============================================================
   OUTFLOWS  (add / edit / delete)
============================================================ */
function resetOutForm() {
    editingId = null;
    $("outTitle").value = "";
    $("outAmount").value = "";
    $("outNote").value = "";
    $("outInDaily").checked = false;
    $("outCategory").value = OUT_CATEGORIES[0];

    const { first, last } = monthBounds(curMonth);
    $("outDate").min = first;
    $("outDate").max = last;
    const today = todayStr();
    $("outDate").value = (today >= first && today <= last) ? today : first;

    $("outFormTitle").textContent = "Add money going out";
    $("saveOutBtn").innerHTML = '<i class="fa-solid fa-plus me-1"></i> Add';
    $("cancelEditBtn").classList.add("d-none");
}

function startEdit(id) {
    const o = (outByMonth[curMonth] || []).find(x => x.id === id);
    if (!o) return;
    editingId = id;
    $("outTitle").value = o.title;
    $("outCategory").value = OUT_CATEGORIES.includes(o.category) ? o.category : "Other";
    $("outAmount").value = num(o.amount);
    $("outDate").value = o.paid_on || monthBounds(curMonth).first;
    $("outNote").value = o.note || "";
    $("outInDaily").checked = !!o.in_daily;

    $("outFormTitle").textContent = "Edit entry";
    $("saveOutBtn").innerHTML = '<i class="fa-solid fa-floppy-disk me-1"></i> Update';
    $("cancelEditBtn").classList.remove("d-none");
    $("outForm").scrollIntoView({ behavior: "smooth", block: "center" });
    $("outTitle").focus();
}

async function saveOutflow() {
    const title = $("outTitle").value.trim().replace(/\s+/g, " ");
    const amount = num($("outAmount").value);
    const paidOn = $("outDate").value || null;

    if (!title) return showError("Please enter what the money was for.");
    if (!(amount > 0)) return showError("Please enter a valid amount.");
    if (paidOn) {
        const { first, last } = monthBounds(curMonth);
        if (paidOn < first || paidOn > last) return showError(`Date must be inside ${monthLabel(curMonth)}.`);
    }

    const row = {
        user_id: currentUser.id,
        month: curMonth,
        title,
        category: $("outCategory").value || "Other",
        amount,
        paid_on: paidOn,
        note: $("outNote").value.trim() || null,
        in_daily: $("outInDaily").checked
    };

    const btn = $("saveOutBtn");
    setBusy(btn, true, "Saving...");
    try {
        if (editingId) {
            const { data, error } = await db.from("salary_outflows")
                .update(row).eq("id", editingId).eq("user_id", currentUser.id).select().single();
            if (error) throw error;
            const list = outByMonth[curMonth] || [];
            const i = list.findIndex(x => x.id === editingId);
            if (i >= 0) list[i] = data;
            showSuccess("Entry updated.");
        } else {
            const { data, error } = await db.from("salary_outflows").insert([row]).select().single();
            if (error) throw error;
            (outByMonth[curMonth] ||= []).push(data);
            showSuccess(`Added ${money(amount)} for ${title}.`);
        }
        resetOutForm();
        render();
        $("outTitle").focus();
    } catch (error) {
        console.error("Save outflow error:", error);
        if (looksLikeMissingTable(error)) $("setupNotice").classList.remove("d-none");
        showError(error.message || "Unable to save.");
    } finally {
        setBusy(btn, false);
    }
}

async function deleteOutflow(id) {
    const o = (outByMonth[curMonth] || []).find(x => x.id === id);
    if (!o) return;
    const ok = await confirmDialog(`Delete "${o.title}" (${money(o.amount)})?`, "Delete");
    if (!ok) return;
    try {
        const { error } = await db.from("salary_outflows").delete().eq("id", id).eq("user_id", currentUser.id);
        if (error) throw error;
        outByMonth[curMonth] = (outByMonth[curMonth] || []).filter(x => x.id !== id);
        if (editingId === id) resetOutForm();
        showSuccess("Entry deleted.");
        render();
    } catch (error) {
        console.error(error);
        showError(error.message || "Unable to delete.");
    }
}