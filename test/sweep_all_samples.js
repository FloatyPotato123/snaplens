const { Worker } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const os = require('os');

async function runSweep() {
    const samplesDir = path.join(__dirname, 'samples');
    const files = fs.readdirSync(samplesDir)
        .filter(f => (f.endsWith('.png') || f.endsWith('.jpg') || f.endsWith('.jpeg')) && !f.startsWith('tmp_'))
        .sort();

    console.log(`================================================================================`);
    console.log(`🚀 COMPREHENSIVE FULL SWEEP ACROSS ALL ${files.length} SAMPLE SCREENSHOTS`);
    console.log(`   Running real layout slicer + SIMD coarse ZNCC + bipartite assignment`);
    console.log(`================================================================================\n`);

    const numWorkers = Math.min(files.length, Math.max(2, os.cpus().length - 1));
    const workerScript = path.join(__dirname, 'sweep_worker.js');

    // Worker pool
    const queue = [...files];
    const results = [];
    let completed = 0;

    const tStart = Date.now();

    const runWorkerThread = () => {
        return new Promise((resolve) => {
            const worker = new Worker(workerScript);

            const processNext = () => {
                if (queue.length === 0) {
                    worker.terminate();
                    resolve();
                    return;
                }
                const file = queue.shift();
                worker.postMessage(file);
            };

            worker.on('message', (res) => {
                completed++;
                results.push(res);
                const flag = res.error ? '❌ ERROR' : (res.lowConfCount > 0 ? `⚠️ ${res.lowConfCount} low-conf` : '✅ CLEAN');
                console.log(`[${completed.toString().padStart(2, ' ')}/${files.length}] ${res.file.padEnd(34, ' ')} | ${res.layout || 'N/A'} | avg: ${res.avgScore || 0}% | min: ${res.minScore || 0}% | ${flag} (${res.elapsed}ms)`);
                processNext();
            });

            worker.on('error', (err) => {
                completed++;
                results.push({ file: 'worker_error', error: err.message });
                processNext();
            });

            processNext();
        });
    };

    const workerPromises = [];
    for (let i = 0; i < numWorkers; i++) {
        workerPromises.push(runWorkerThread());
    }

    await Promise.all(workerPromises);
    const totalElapsed = Date.now() - tStart;

    // Sort results by file name
    results.sort((a, b) => (a.file || '').localeCompare(b.file || ''));

    console.log(`\n================================================================================`);
    console.log(`📊 FULL SWEEP RESULTS SUMMARY (${results.length} files scanned in ${(totalElapsed/1000).toFixed(1)}s)`);
    console.log(`================================================================================`);

    const cleanDecks = results.filter(r => !r.error && r.lowConfCount === 0);
    const partiallyLowDecks = results.filter(r => !r.error && r.lowConfCount > 0 && r.lowConfCount <= 3);
    const failedDecks = results.filter(r => r.error || r.lowConfCount > 3);

    console.log(`\n✅ High Confidence (100% cards >= 50% confidence): ${cleanDecks.length}/${results.length}`);
    console.log(`⚠️ Borderline (1-3 cards < 50% confidence):         ${partiallyLowDecks.length}/${results.length}`);
    console.log(`❌ Severe Issues (>3 cards < 50% or error):          ${failedDecks.length}/${results.length}`);

    console.log(`\n--- ❌ SEVERE ISSUES & FAILING SCREENSHOTS ---`);
    for (const f of failedDecks) {
        console.log(`\n📌 ${f.file} (${f.layout || 'FAILED'} - ${f.dimensions || 'N/A'})`);
        if (f.error) {
            console.log(`   Error: ${f.error}`);
        } else {
            console.log(`   Avg: ${f.avgScore}% | Min: ${f.minScore}% | Low-conf count: ${f.lowConfCount}/12`);
            for (const c of f.cards) {
                const mark = c.score < 50 ? '❌ LOW' : '  ok ';
                console.log(`     Slot #${c.slot.toString().padStart(2, ' ')}: [${c.score}%] ${c.name} [${mark}]`);
            }
        }
    }

    console.log(`\n--- ⚠️ BORDERLINE SCREENSHOTS (1-3 low confidence cards) ---`);
    for (const f of partiallyLowDecks) {
        console.log(`\n📌 ${f.file} (${f.layout} - avg: ${f.avgScore}%, min: ${f.minScore}%)`);
        const lows = f.cards.filter(c => c.score < 50);
        for (const c of lows) {
            console.log(`     Slot #${c.slot}: [${c.score}%] ${c.name} (low confidence)`);
        }
    }

    // Save full JSON output for audit
    fs.writeFileSync(path.join(__dirname, 'sweep_results.json'), JSON.stringify(results, null, 2));
    console.log(`\nFull detailed breakdown saved to test/sweep_results.json\n`);
}

runSweep();
