#!/usr/bin/env node
"use strict";

// No dependencies, network requests, runtime data, or environment secrets.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const ROOT = path.resolve(__dirname, "..");
const OUTPUT = "人力资源管理系统开发架构.html";
const SOURCE = "技术文档/系统开发架构.source.json";
const args = process.argv.slice(2);
if (args.some(arg => !["--check", "--watch"].includes(arg)) || args.length > 1) {
  console.error("Usage: node scripts/generate-architecture.cjs [--check | --watch]");
  process.exit(2);
}

const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const e = escapeHtml;
const list = values => values.map(value => `<li>${e(value)}</li>`).join("");
const chips = values => values.map(value => `<span class="chip">${e(value)}</span>`).join("");

function safeFile(relative) {
  const absolute = path.resolve(ROOT, relative);
  if (!absolute.startsWith(ROOT + path.sep)) throw new Error("Path outside project: " + relative);
  let current = ROOT;
  for (const part of path.relative(ROOT, absolute).split(path.sep)) {
    current = path.join(current, part);
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (info && info.isSymbolicLink()) throw new Error("Symbolic links are excluded: " + relative);
  }
  return absolute;
}

function read(relative) {
  return fs.readFileSync(safeFile(relative), "utf8").replace(/\r\n/g, "\n");
}

function collectFiles() {
  const found = [];
  function walk(directory, accept) {
    const absolute = safeFile(directory);
    if (!fs.existsSync(absolute)) return;
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("Symbolic links are excluded: " + directory + "/" + entry.name);
      const relative = directory + "/" + entry.name;
      if (entry.isDirectory()) walk(relative, accept);
      else if (entry.isFile() && accept(relative)) found.push(relative);
    }
  }
  for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (entry.isFile() && entry.name !== OUTPUT && (/\.html$/.test(entry.name) || /^(?:README|AGENTS|\d{4}-\d{2}-\d{2})\.md$/.test(entry.name))) found.push(entry.name);
  }
  for (const relative of ["server/server.js", "server/auth-service.js", "server/sms-verification.js", "server/sms-aliyun.js", "server/approval-workflow.js", "server/approval-notifications.js", "server/mysql-store.js", "server/mysql-auth-store.js", "server/migrate-mysql.js", "server/ai-reporting.js", "server/ai-provider.js", "server/ai-service.js", "server/package.json", "server/config.example.json", "deploy/sms.env.example", "deploy/approval-sms.env.example", "deploy/approval-workflow-release.json", "deploy/mysql-relational-release.json", "deploy/ai-reporting-release.json", "sw.js", "manifest.json", ".gitignore", "LICENSE-SheetJS.txt", ".github/CODEOWNERS"]) {
    if (fs.existsSync(safeFile(relative))) found.push(relative);
  }
  // Explicit public directories only. Never recurse into server/, server/data,
  // node_modules, .git, local configurations, archives, or logs.
  for (const file of ["deploy/personnel-speed-release.json", "tests/fixtures/mysql-20261125/mysql-store.js", "tests/fixtures/mysql-20261125/mysql-auth-store.js"]) {
    if (fs.existsSync(safeFile(file))) found.push(file);
  }
  if (fs.existsSync(safeFile("deploy/request-import-release.json"))) found.push("deploy/request-import-release.json");
  for (const name of ["hr-development", "hr-development-schema", "hr-recruitment", "hr-training", "comp-time-import", "request-import"]) {
    const file = `server/${name}.js`;
    if (fs.existsSync(safeFile(file))) found.push(file);
  }
  // Frozen public code for the already-issued historical diagnostic, never data.
  if (fs.existsSync(safeFile("tests/fixtures/mysql-store-20261123.js"))) found.push("tests/fixtures/mysql-store-20261123.js");
  walk("js", file => file.endsWith(".js"));
  walk("css", file => file.endsWith(".css"));
  walk("tests", file => file.endsWith(".test.js"));
  walk("scripts", file => file.endsWith(".cjs"));
  // Explicit video production sources only; never read MP4, WAV, rendered PNG,
  // temporary build directories, or arbitrary files from a media directory.
  for (const relative of [
    "scripts/video/build-video.py",
    "scripts/video/render-scenes.ps1",
    "scripts/video/synthesize-narration.ps1",
    "视频/人力资源管理系统使用与技术介绍/README.md",
    "视频/人力资源管理系统使用与技术介绍/分镜脚本.json",
    "视频/人力资源管理系统使用与技术介绍/离线播放.html",
    "视频/人力资源管理系统使用与技术介绍/视频信息.json",
    "视频/人力资源管理系统使用与技术介绍/字幕.srt",
    "视频/人力资源管理系统使用与技术介绍/字幕.vtt"
  ]) {
    if (fs.existsSync(safeFile(relative))) found.push(relative);
  }
  walk("技术文档", file => /\.(md|source\.json)$/.test(file));
  walk("updates", file => /\/\d{4}-\d{2}-\d{2}\.md$/.test(file));
  walk("deploy", file => /\.(sh|py)$/.test(file));
  walk(".github/workflows", file => /\.ya?ml$/.test(file));
  return [...new Set(found)].sort();
}

function loadModel() {
  const source = JSON.parse(read(SOURCE));
  if (source.schemaVersion !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(source.updatedAt)) throw new Error("Invalid architecture source schema or date");
  const files = collectFiles();
  const hash = crypto.createHash("sha256");
  for (const file of files) hash.update(file + "\0" + read(file) + "\0");
  const modulePaths = [...new Set(source.modules.flatMap(module => module.files))];
  for (const file of [...modulePaths, ...source.references.map(item => item.path)]) {
    if (!files.includes(file)) throw new Error("Document references a missing or non-public source: " + file);
  }
  const serverPackage = JSON.parse(read("server/package.json"));
  const updates = files.filter(file => /^updates\/\d{4}-\d{2}-\d{2}\.md$/.test(file)).sort().reverse().map(file => {
    const lines = read(file).split("\n");
    return { date: path.basename(file, ".md"), title: (lines.find(line => /^# /.test(line)) || "# 项目更新").replace(/^# /, "").replace(/^\d{4}-\d{2}-\d{2}\s*/, ""), items: lines.filter(line => /^- /.test(line)).map(line => line.slice(2)), path: file };
  });
  if (!updates.some(update => update.date === source.updatedAt)) throw new Error("Missing dated update record for " + source.updatedAt);
  return { ...source, fingerprint: hash.digest("hex"), sourceFiles: files, serverPackage: { name: serverPackage.name, version: serverPackage.version, dependencies: serverPackage.dependencies || {} }, updates, testFiles: files.filter(file => file.startsWith("tests/")), modulePaths };
}

function render(model) {
  const sections = [["overview", "01", "系统概览"], ["architecture", "02", "总体架构"], ["stack", "03", "技术栈"], ["modules", "04", "模块地图"], ["permissions", "05", "账号与权限"], ["data", "06", "数据与接口"], ["development", "07", "开发与验证"], ["deployment", "08", "部署与恢复"], ["maintenance", "09", "持续更新"], ["history", "10", "更新记录"]];
  const heading = (number, title, description) => `<div class="section-heading"><div><p class="eyebrow">CHAPTER ${number}</p><h2>${title}</h2></div><p>${description}</p></div>`;
  const cards = model.modules.map(module => `<article class="module-card searchable" data-search="${e([module.name, module.description, module.scope, ...module.files].join(" "))}"><div class="card-top"><h3>${e(module.name)}</h3><span class="scope">${e(module.scope)}</span></div><p>${e(module.description)}</p><div class="file-list">${module.files.map(file => `<code>${e(file)}</code>`).join("")}</div></article>`).join("");
  const rolePanels = model.roles.map((role, index) => `<div class="role-panel" id="role-${e(role.id)}" role="tabpanel" aria-labelledby="tab-${e(role.id)}"${index ? " hidden" : ""}><div class="role-title"><div><span class="pill">${e(role.tag)}</span><h3>${e(role.name)}</h3></div><span class="role-code">${e(role.id)}</span></div><p>${e(role.description)}</p><ul class="visible-list">${list(role.visible)}</ul><p class="role-note">${e(role.restricted)}</p></div>`).join("");
  const sourceJson = JSON.stringify(model).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${e(model.systemName)}开发架构、技术栈、角色权限、数据流与阿里云部署说明。">
<meta name="architecture-fingerprint" content="${model.fingerprint}">
<meta name="architecture-updated" content="${e(model.updatedAt)}">
<title>${e(model.systemName)} · 开发架构与部署</title>
<style>
:root{--paper:#f5f6f2;--card:#fff;--ink:#172c31;--muted:#596d70;--line:#dce5e0;--green:#12695b;--mint:#e0eee8;--blue:#245e83;--nav:#102c30;--shadow:0 10px 35px #163b3010;--radius:18px}*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:28px}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.75 "Microsoft YaHei","PingFang SC",system-ui,sans-serif}a{color:inherit}button,input{font:inherit}button{cursor:pointer}button:focus-visible,a:focus-visible,input:focus-visible,summary:focus-visible{outline:3px solid #2c8aab;outline-offset:4px}[hidden]{display:none!important}.layout{display:grid;grid-template-columns:238px minmax(0,1fr);min-height:100vh}.sidebar{position:sticky;top:0;height:100vh;background:var(--nav);color:#d7e9e2;padding:33px 23px;display:flex;flex-direction:column;overflow:auto}.brand-mark{display:grid;place-items:center;width:45px;height:45px;border:1px solid #477268;border-radius:12px;color:#b5e6ca;font-weight:750;letter-spacing:1px}.brand{margin:16px 0 2px;font-size:17px;line-height:1.6;color:#fff}.brand-sub{font-size:11px;letter-spacing:2px;color:#9ebbb2}.sidebar nav{margin:30px -6px 22px;display:grid;gap:5px}.nav-link{display:flex;gap:13px;padding:9px 12px;text-decoration:none;font-size:13px;border-radius:8px;color:#bcd1ca;border:1px solid transparent}.nav-link span{font-family:monospace;color:#7b9f94;font-size:11px;padding-top:3px}.nav-link:hover,.nav-link.active{color:#fff;background:#21473f;border-color:#355b51}.nav-link.active span{color:#b5e6ca}.sidebar-bottom{margin-top:auto;padding-top:22px;border-top:1px solid #305047;font-size:11px;color:#a5beb5}.sidebar-bottom strong{color:#dbeae3;font-weight:500}.main{width:min(1212px,100%);padding:37px 52px 34px;margin:auto}.topbar{display:flex;align-items:center;justify-content:space-between;gap:18px;padding-bottom:25px;font-size:12px;color:var(--muted)}.breadcrumbs{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.dot{width:7px;height:7px;background:#29785e;border-radius:50%;display:inline-block}.print-button{background:#fff;border:1px solid var(--line);color:var(--ink);border-radius:8px;padding:8px 14px;white-space:nowrap;font-size:12px}.print-button:hover{border-color:var(--green)}.hero{position:relative;overflow:hidden;padding:39px 39px 30px;border-radius:22px;background:#e7ede5;border:1px solid #d9e2d6}.hero:after{content:"";position:absolute;width:270px;height:270px;right:-90px;top:-98px;border:42px solid #d6e2d1;border-radius:50%;opacity:.7;pointer-events:none}.eyebrow{font:600 10px/1.5 system-ui,sans-serif;letter-spacing:2px;color:var(--green);margin:0 0 9px}.hero-label{display:flex;align-items:center;gap:12px;position:relative;z-index:1}.hero h1{font-size:clamp(28px,3.1vw,43px);line-height:1.38;letter-spacing:-1.5px;margin:16px 0 9px;font-weight:740;position:relative;z-index:1}.hero h1 span{display:block;font-size:.58em;letter-spacing:0;font-weight:450;margin-top:6px}.hero-description{max-width:760px;color:#48615b;font-size:14px;margin:20px 0 24px;position:relative;z-index:1}.hero-tags{display:flex;gap:9px;flex-wrap:wrap}.pill,.chip{display:inline-flex;align-items:center;font-size:11px;padding:3px 10px;border-radius:5px;background:#fff8;border:1px solid #cbdad0;color:#375b4e}.hero-foot{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:30px;padding-top:18px;border-top:1px solid #cedbcd;font-size:11px;color:#587163}.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:13px;margin:18px 0 36px}.stat{padding:19px 20px;background:var(--card);border:1px solid var(--line);border-radius:12px}.stat strong{display:block;font-size:27px;line-height:1.2;font-weight:620;letter-spacing:-1px}.stat span{display:block;color:var(--muted);font-size:11px;margin-top:6px}.stat small{font-size:11px;font-weight:400;letter-spacing:0;padding-left:5px;color:var(--green)}section{margin:0 0 44px;scroll-margin-top:22px}.section-heading{display:flex;gap:24px;justify-content:space-between;align-items:flex-end;margin:0 0 18px}.section-heading h2{font-size:23px;font-weight:680;line-height:1.4;margin:0;letter-spacing:-.4px}.section-heading .eyebrow{margin-bottom:4px}.section-heading>p{margin:0;max-width:420px;color:var(--muted);font-size:12px}.panel{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:24px;box-shadow:var(--shadow)}.architecture{background:var(--nav);color:#e6f1ec;padding:25px;border-radius:var(--radius);overflow:hidden}.architecture-caption{display:flex;justify-content:space-between;align-items:center;margin-bottom:22px;color:#b4d3c6;font-size:11px;gap:12px;flex-wrap:wrap}.architecture-caption strong{color:#e4f0e9;font-size:13px;font-weight:500}.pipeline{display:grid;grid-template-columns:1fr 21px 1fr 21px 1fr;align-items:stretch;gap:8px}.node{border:1px solid #45655c;border-radius:12px;padding:20px 17px;display:flex;flex-direction:column;justify-content:center;background:#1c3b37;min-width:0}.node .node-kicker{font:10px monospace;letter-spacing:1px;color:#a8c3b6}.node strong{font-size:18px;font-weight:580;margin:8px 0}.node small{font-size:11px;color:#bed2c8}.node-accent{background:#315446;border-color:#80a48d}.arrow{display:grid;place-items:center;color:#91b5a2;font-size:20px}.data-row{margin:16px 0 0;display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.data-node{border:1px dashed #527263;padding:12px 14px;border-radius:9px;font-size:12px}.data-node span{display:block;color:#a9c6b5;font-size:10px;margin-top:4px}.boundary-line{margin:19px 0 0;padding-top:14px;border-top:1px solid #38574a;color:#b8cdbf;font-size:11px}.layer-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:14px}.layer{background:#fff;border:1px solid var(--line);border-radius:12px;padding:18px}.layer-top{display:flex;gap:10px;align-items:center}.layer-number{font-family:monospace;font-size:11px;color:var(--green)}h3{font-size:15px;margin:0;font-weight:650}.layer p,.module-card p,.storage-card p{font-size:12px;color:var(--muted);margin:9px 0}.layer small{display:block;font-size:10px;color:var(--green);margin-top:3px}code{font:11px/1.7 Consolas,"SFMono-Regular",monospace;overflow-wrap:anywhere}.table-wrap{overflow-x:auto;background:#fff;border:1px solid var(--line);border-radius:14px}table{width:100%;border-collapse:collapse;font-size:12px;min-width:630px;text-align:left}th{padding:13px 17px;background:#edf2ed;color:#52685c;font-size:10px;letter-spacing:.5px;font-weight:650}td{padding:15px 17px;border-top:1px solid #e8ede7;vertical-align:top}td:first-child{white-space:nowrap}td strong{font-weight:650}td small{display:block;color:var(--muted);font-size:10px;margin-top:4px}td .version{display:block;color:var(--green);font-size:10px;line-height:1.7;margin-top:5px}.dependency-note{padding:13px 17px;background:#eef3ed;border:1px solid var(--line);border-radius:9px;margin-top:12px;font-size:11px;color:#46604e}.module-toolbar{display:flex;align-items:center;gap:12px;margin-bottom:13px}.search{width:100%;max-width:430px;border:1px solid #cad8ce;border-radius:9px;padding:10px 13px;background:#fff;color:var(--ink);font-size:12px}.search-count{font-size:11px;color:var(--muted);white-space:nowrap}.module-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}.module-card{background:#fff;border:1px solid var(--line);border-radius:13px;padding:20px;min-width:0}.card-top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.scope{background:#eef3ed;color:#46664f;border-radius:4px;padding:2px 6px;font-size:9px;white-space:nowrap}.file-list{display:flex;gap:5px;flex-wrap:wrap;margin-top:13px}.file-list code{background:#f3f5f1;padding:2px 6px;color:#647363;font-size:9px;border-radius:4px}.empty-message{padding:26px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:12px}.permission-layout{display:grid;grid-template-columns:1.06fr 1fr;gap:14px}.role-box{background:#fff;border:1px solid var(--line);border-radius:16px;overflow:hidden}.role-tabs{display:flex;padding:7px;background:#edf2ed;gap:5px}.role-tabs button{flex:1;padding:9px 5px;border:0;background:transparent;color:#536a5a;font-size:12px;border-radius:7px}.role-tabs button[aria-selected=true]{background:var(--green);color:#fff;box-shadow:0 3px 9px #12695b20}.role-panel{padding:24px}.role-title{display:flex;align-items:center;justify-content:space-between}.role-title h3{font-size:24px;margin-top:7px}.role-code{font:12px monospace;color:#6a806b;padding:5px 9px;background:#eef3ed;border-radius:6px}.role-panel>p{font-size:12px;color:var(--muted)}.visible-list{display:grid;grid-template-columns:1fr 1fr;padding:0;gap:9px;list-style:none;margin:18px 0}.visible-list li{padding:10px 12px;background:#edf4ef;border:1px solid #dce9de;border-radius:7px;font-size:11px;color:#2b6044}.role-panel .role-note{border-top:1px solid var(--line);padding-top:13px;font-size:11px;margin:18px 0 0}.registration{padding:24px;background:#edf2e9;border:1px solid #dae4d5;border-radius:16px}.registration h3{font-size:17px;margin-bottom:15px}.field-group{margin-bottom:17px}.field-group strong{display:block;font-size:11px;margin-bottom:7px;color:#52694d}.field-group .chip{margin:0 5px 5px 0;font-size:10px;background:#fff}.registration ul{padding-left:17px;font-size:11px;color:#55694f;margin:16px 0 0}.registration li{margin-bottom:7px}.security-strip{margin-top:14px;background:#fff;border:1px solid var(--line);padding:18px 22px;border-radius:12px}.security-strip strong{font-size:12px;color:var(--green)}.security-strip ul{display:grid;grid-template-columns:1fr 1fr;gap:8px 24px;padding-left:15px;font-size:11px;color:var(--muted);margin:10px 0 0}.storage-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}.storage-card{padding:20px;border:1px solid var(--line);border-radius:13px;background:#fff}.storage-card code{display:block;color:var(--green);margin-top:6px}.storage-card .backup-note{font-size:10px;color:#58705c;border-top:1px solid #e6ede4;padding-top:10px;margin-bottom:0}.flow-title{font-size:15px;margin:25px 0 13px}.flow-list{list-style:none;padding:0;counter-reset:steps;display:grid;gap:9px;margin:0 0 20px}.flow-list li{counter-increment:steps;display:flex;align-items:flex-start;gap:12px;padding:12px 16px;background:#eaf0e8;border-radius:9px;font-size:12px;color:#455e48}.flow-list li:before{content:counter(steps,decimal-leading-zero);font-family:monospace;color:#2a6d4d}.method{font:10px monospace;color:#1c7059;white-space:nowrap}.api-code{color:#385c6a;font-size:10px}.command-grid{display:grid;grid-template-columns:1fr 1fr;gap:13px}.command-card{border:1px solid var(--line);border-radius:12px;background:#fff;overflow:hidden;min-width:0}.command-label{padding:15px 18px}.command-label h3{font-size:13px}.command-label p{margin:3px 0 0;color:var(--muted);font-size:10px}pre{background:#162e31;color:#d4e8db;margin:0;padding:17px 18px;overflow-x:auto;white-space:pre-wrap;word-break:break-word;line-height:1.7;min-height:69px}pre code{font-size:11px}.verification-note{padding:15px 18px;border:1px solid var(--line);border-radius:10px;margin-top:13px;color:var(--muted);font-size:11px}.environment{display:grid;grid-template-columns:1fr 1fr;gap:0 27px;padding:8px 23px;background:#fff;border:1px solid var(--line);border-radius:14px}.environment-item{display:grid;grid-template-columns:90px minmax(0,1fr);gap:13px;padding:13px 0;border-bottom:1px solid #edf0ea;font-size:11px}.environment-item:nth-last-child(-n+2){border-bottom:0}.environment-item dt{color:var(--muted)}.environment-item dd{margin:0;overflow-wrap:anywhere;font-weight:500}.deploy-timeline{margin-top:18px;display:grid;grid-template-columns:1fr 1fr;gap:12px}.deploy-step{background:#fff;border:1px solid var(--line);border-radius:12px;padding:19px;display:flex;gap:15px}.step-number{font:22px/1.6 monospace;color:#a0b7a3}.deploy-step h3{font-size:13px}.deploy-step p{font-size:11px;color:var(--muted);margin:5px 0 0}.release-note{margin-top:15px;border-left:3px solid #9c8536;padding:14px 18px;background:#f0eddd;border-radius:0 9px 9px 0;color:#675d39;font-size:11px}.release-note strong{display:block;margin-bottom:4px;font-size:12px}.maintenance-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.maintenance-card{border:1px solid var(--line);border-radius:12px;padding:19px;background:#fff}.maintenance-card p{font-size:11px;color:var(--muted);margin:7px 0 0}.maintenance-path{display:flex;align-items:center;justify-content:center;gap:12px;flex-wrap:wrap;padding:18px;background:#dfece2;border-radius:10px;margin-top:15px;font-size:11px;color:#28593e}.maintenance-path code{padding:4px 8px;background:#fff9;border-radius:5px;font-size:10px}.history-list{display:grid;gap:12px}.history-entry{background:#fff;border:1px solid var(--line);border-radius:12px;padding:18px 21px}.history-entry summary{display:flex;align-items:center;gap:17px;cursor:pointer;font-size:13px;list-style:none}.history-entry summary:after{content:"+";font-size:20px;color:#63866b;margin-left:auto}.history-entry[open] summary:after{content:"−"}.history-entry time{color:var(--green);font:11px monospace;white-space:nowrap}.history-entry ul{padding-left:18px;font-size:11px;color:var(--muted);margin:14px 0 0}.history-entry li{margin:7px 0}.history-entry .history-path{margin:12px 0 0;color:#7b8d7b;font-size:10px}.reference-list{padding:17px 20px;margin-top:15px;border:1px solid var(--line);border-radius:12px;font-size:11px;display:grid;grid-template-columns:1fr 1fr;gap:9px 23px}.reference-list code{font-size:10px;color:var(--green);display:block}.references-title{font-size:13px;margin:22px 0 -2px}.footer{padding:25px 0 10px;border-top:1px solid var(--line);display:flex;justify-content:space-between;gap:15px;font-size:10px;color:#6a7f71}.footer code{font-size:9px}.noscript{background:#fff2cd;padding:10px 15px;border-radius:8px;font-size:12px;margin-top:15px}.back-top{color:var(--green);text-decoration:none;font-weight:600}.mobile-label{display:none}
@media(min-width:1700px){.main{padding-left:68px;padding-right:68px}}@media(max-width:1100px){.layout{grid-template-columns:200px minmax(0,1fr)}.sidebar{padding:28px 18px}.main{padding:28px}.section-heading{align-items:flex-start;flex-direction:column;gap:8px}.section-heading>p{max-width:none}.card-top{flex-direction:column;gap:5px}.hero{padding:29px}.permission-layout{grid-template-columns:1fr}.security-strip ul{grid-template-columns:1fr}.node{padding:17px 13px}.node strong{font-size:16px}.environment{grid-template-columns:1fr}.environment-item:nth-last-child(2){border-bottom:1px solid #edf0ea}}@media(max-width:720px){html{scroll-padding-top:90px}.layout{display:block}.sidebar{position:sticky;top:0;height:auto;z-index:20;padding:12px 16px;display:block}.brand-mark,.brand-sub,.sidebar-bottom{display:none}.brand{font-size:13px;margin:0 0 7px}.sidebar nav{display:flex;overflow:auto;margin:0 -4px;padding-bottom:3px;gap:4px}.nav-link{white-space:nowrap;font-size:11px;padding:4px 8px;gap:5px}.nav-link span{display:none}.main{padding:21px 16px}.topbar{padding-bottom:17px;font-size:10px;gap:10px}.breadcrumbs .desktop-only{display:none}.print-button{font-size:10px;padding:6px 10px}.hero{padding:25px 21px 21px;border-radius:15px}.hero h1{font-size:29px;letter-spacing:-1px}.hero-description{font-size:12px;margin:17px 0}.hero-tags{gap:6px}.pill,.chip{font-size:9px}.hero-foot{font-size:9px;gap:5px;margin-top:23px}.stats{grid-template-columns:repeat(2,1fr);gap:9px;margin-top:12px}.stat{padding:16px}.stat strong{font-size:25px}.section-heading h2{font-size:21px}.section-heading>p{font-size:11px}.layer-grid,.module-grid,.storage-grid,.command-grid,.maintenance-grid,.deploy-timeline,.reference-list{grid-template-columns:1fr}.pipeline{grid-template-columns:1fr;gap:8px}.node{padding:14px 17px}.node strong{margin:3px 0;font-size:16px}.arrow{line-height:1;transform:rotate(90deg);height:18px}.data-row{grid-template-columns:1fr;gap:8px}.data-node{padding:10px 14px}.architecture{padding:20px}.architecture-caption{margin-bottom:14px}.module-toolbar{align-items:stretch;flex-direction:column;gap:6px}.search{max-width:none}.card-top{flex-direction:row;align-items:flex-start}.module-card{padding:18px}.visible-list{gap:7px}.role-panel{padding:20px}.registration{padding:20px}.environment{padding:5px 17px}.environment-item{grid-template-columns:79px 1fr;font-size:10px}.history-entry{padding:16px}.history-entry summary{gap:9px;font-size:11px;align-items:flex-start}.footer{flex-direction:column;gap:8px}section{scroll-margin-top:105px;margin-bottom:35px}.hero:after{width:210px;height:210px;right:-115px;top:-115px}}
@media print{html{scroll-behavior:auto}body{background:#fff;font-size:10pt;-webkit-print-color-adjust:exact;print-color-adjust:exact}.layout{display:block}.sidebar,.print-button,.module-toolbar,.back-top{display:none!important}.main{width:100%;max-width:none;margin:0;padding:0}.hero{padding:23px;background:#edf1e9;break-inside:avoid}.hero h1{font-size:29px}.hero-foot{margin-top:16px}.topbar{padding:0 0 12px}.stats{margin-bottom:24px}.stat{padding:12px}section{margin-bottom:27px;scroll-margin:0}.section-heading{flex-direction:row;align-items:flex-end}.section-heading h2{font-size:20px}.section-heading>p{font-size:9px}.module-card,.layer,.storage-card,.command-card,.deploy-step,.maintenance-card,.history-entry,.security-strip{break-inside:avoid;box-shadow:none}.architecture{break-inside:avoid}.permission-layout{grid-template-columns:1fr}.role-tabs{display:none}.role-panel[hidden]{display:block!important}.role-panel{border-bottom:1px solid var(--line);break-inside:avoid}.role-title h3{font-size:18px}.visible-list{grid-template-columns:repeat(4,1fr)}.history-entry ul{display:block!important}.table-wrap{overflow:visible}table{min-width:0;font-size:9px}th,td{padding:9px}.environment{grid-template-columns:1fr 1fr}.environment-item{font-size:9px}.release-note{break-inside:avoid}.footer{padding-top:15px}a{text-decoration:none}.command-grid{grid-template-columns:1fr 1fr}.role-note{margin-top:10px!important}.role-panel{padding:18px}.hero:after{display:none}}
</style>
</head>
<body>
<div class="layout">
<aside class="sidebar" aria-label="文档导航"><div class="brand-mark" aria-hidden="true">HR</div><p class="brand">${e(model.systemName)}<br>开发与交付手册</p><span class="brand-sub">ENGINEERING HANDBOOK</span><nav aria-label="章节">${sections.map(([id, number, title]) => `<a class="nav-link${id === "overview" ? " active" : ""}" href="#${id}"><span>${number}</span>${title}</a>`).join("")}</nav><div class="sidebar-bottom">维护日期<br><strong>${e(model.updatedAt)} · 北京时间</strong><br><br>源码依据<br><strong>当前项目公开代码</strong><br>离线可读 · 持续维护</div></aside>
<main class="main">
<div class="topbar"><div class="breadcrumbs"><span class="dot" aria-hidden="true"></span><span>${e(model.organization)}</span><span class="desktop-only">/</span><span class="desktop-only">技术文档</span></div><button class="print-button" type="button" id="printButton">打印 / 保存 PDF ↗</button></div>
<section id="overview" aria-labelledby="pageTitle"><div class="hero"><div class="hero-label"><span class="eyebrow">SYSTEM ARCHITECTURE</span><span class="pill">架构文档 · V${e(model.updatedAt.replace(/-/g, "."))}</span></div><h1 id="pageTitle">${e(model.systemName)}<span>${e(model.subtitle)}</span></h1><p class="hero-description">${e(model.introduction)}</p><div class="hero-tags">${chips(["原生前端", "Node.js 服务", "MySQL 关系表", "服务端权限", "阿里云 ECS"])}</div><div class="hero-foot"><span>业务基线：${e(model.businessBaseline)}</span><span>同一 HTML 持续更新 · 资源全部内嵌</span></div></div><div class="stats"><div class="stat"><strong>${model.modules.length}<small>组</small></strong><span>业务与基础模块</span></div><div class="stat"><strong>${model.roles.length}<small>类</small></strong><span>服务端角色范围</span></div><div class="stat"><strong>${model.testFiles.length}<small>个</small></strong><span>业务测试文件</span></div><div class="stat"><strong>01<small>份</small></strong><span>固定架构 HTML</span></div></div><noscript><p class="noscript">正文可正常离线阅读。启用 JavaScript 后可使用角色切换与搜索；打印可使用浏览器菜单。</p></noscript></section>
<section id="architecture">${heading("02", "从浏览器到数据存储", "单应用进程提供页面与 API，认证、范围校验和持久化均在服务端完成。")}
<div class="architecture" aria-label="浏览器到 Nginx 到 Node.js，再连接 MySQL、账号 JSON 与短信或飞书接口"><div class="architecture-caption"><strong>请求拓扑 / REQUEST TOPOLOGY</strong><span>公网入口 → 本机应用 → 受保护存储</span></div><div class="pipeline"><div class="node"><span class="node-kicker">CLIENT</span><strong>电脑 / 手机浏览器</strong><small>HTML · CSS · JavaScript<br>Fetch / 同源 Cookie</small></div><div class="arrow" aria-hidden="true">→</div><div class="node"><span class="node-kicker">GATEWAY</span><strong>Nginx</strong><small>HTTP :80<br>HTTPS 需证书配置</small></div><div class="arrow" aria-hidden="true">→</div><div class="node node-accent"><span class="node-kicker">APPLICATION · :8080</span><strong>Node.js</strong><small>认证 / 角色范围 / API<br>systemd 管理进程</small></div></div><div class="data-row"><div class="data-node">MySQL 业务快照<span>system_snapshots / default</span></div><div class="data-node">受保护的 JSON 文件<span>账号 / 组织配置 / 本地数据</span></div><div class="data-node">短信 / 飞书 API<span>短信待开通启用；飞书需配置</span></div></div><p class="boundary-line">访问边界：8080 与 3306 位于内网侧；生产配置、账号与人员数据不作为静态文件公开。</p></div>
<div class="layer-grid">${model.architecture.map((layer, index) => `<article class="layer"><div class="layer-top"><span class="layer-number">0${index + 1}</span><h3>${e(layer.name)}</h3></div><small>${e(layer.technology)}</small><p>${e(layer.description)}</p></article>`).join("")}</div></section>
<section id="stack">${heading("03", "技术选型与实际依赖", "区分代码声明、项目内置资源与部署参考版本；参考版本不等同于当前推荐版本。")}
<div class="table-wrap"><table><caption hidden>技术栈与代码依据</caption><thead><tr><th>层次</th><th>技术 / 版本口径</th><th>用途与代码依据</th></tr></thead><tbody>${model.stack.map(row => `<tr><td>${e(row.layer)}</td><td><strong>${e(row.name)}</strong><span class="version">${e(row.version)}</span></td><td>${e(row.purpose)}<small><code>${e(row.evidence)}</code></small></td></tr>`).join("")}</tbody></table></div><div class="dependency-note">自动读取依赖声明：<code>${e(model.serverPackage.name)}@${e(model.serverPackage.version)}</code>　${Object.entries(model.serverPackage.dependencies).map(([name, version]) => `<code>${e(name)} ${e(version)}</code>`).join(" · ")}。范围来自 <code>server/package.json</code>，不作为实际安装版本证明。</div></section>
<section id="modules">${heading("04", "业务模块地图", "按职责定位代码。搜索模块名称、功能、角色或文件路径。")}
<div class="module-toolbar"><label class="visually-hidden" hidden for="moduleSearch">搜索模块</label><input class="search" id="moduleSearch" type="search" placeholder="搜索模块、功能或文件名…" aria-label="搜索模块、功能或文件名"><span class="search-count" id="searchCount" role="status">共 ${model.modules.length} 组模块</span></div><div class="module-grid">${cards}</div><p class="empty-message" id="emptyMessage" hidden>未找到相关模块，请尝试“人员”“考勤”或文件名。</p></section>
<section id="permissions">${heading("05", "账号与数据权限", "手机号建立账号，employeeId 关联人员；角色与楼栋范围由服务端强制执行。")}
<div class="permission-layout"><div class="role-box"><div class="role-tabs" role="tablist" aria-label="查看角色可见范围">${model.roles.map((role, index) => `<button type="button" role="tab" id="tab-${e(role.id)}" data-role="${e(role.id)}" aria-controls="role-${e(role.id)}" aria-selected="${!index}" tabindex="${index ? -1 : 0}">${e(role.name)}</button>`).join("")}</div>${rolePanels}</div><article class="registration"><h3>手机号注册表单</h3><div class="field-group"><strong>必填信息</strong>${chips(model.registration.required)}</div><div class="field-group"><strong>六项选填 · 默认留空</strong>${chips(model.registration.optional)}</div><ul>${list(model.registration.notes)}</ul></article></div><div class="security-strip"><strong>认证与授权约束</strong><ul>${list(model.security)}</ul></div></section>
<section id="data">${heading("06", "数据存储与请求流", "业务快照、账号和会话分别保存；写入先验证范围与版本，再合并并持久化。")}
<div class="storage-grid">${model.dataStores.map(store => `<article class="storage-card"><h3>${e(store.name)}</h3><code>${e(store.location)}</code><p>${e(store.description)}</p><p class="backup-note">备份要点：${e(store.backup)}</p></article>`).join("")}</div><h3 class="flow-title">一次保存如何完成</h3><ol class="flow-list">${list(model.requestFlow)}</ol><div class="table-wrap"><table><caption hidden>主要接口和权限</caption><thead><tr><th>方法</th><th>接口</th><th>访问范围 / 行为</th></tr></thead><tbody>${model.apis.map(api => `<tr><td><span class="method">${e(api.method)}</span></td><td><code class="api-code">${e(api.path)}</code></td><td><strong>${e(api.access)}</strong><small>${e(api.purpose)}</small></td></tr>`).join("")}</tbody></table></div></section>
<section id="development">${heading("07", "开发、校验与日常命令", "文档生成不需要第三方依赖。业务服务启用 MySQL 时安装 server/package.json 中的依赖。")}
<div class="command-grid">${model.commands.map(command => `<article class="command-card"><div class="command-label"><h3>${e(command.title)}</h3><p>${e(command.language)}</p></div><pre><code>${e(command.code)}</code></pre></article>`).join("")}</div><p class="verification-note">测试入口（自动识别）：${model.testFiles.map(file => `<code>${e(file)}</code>`).join(" / ")}。页面记录测试文件和执行方法；实际通过结果以对应运行记录为准。</p></section>
<section id="deployment">${heading("08", "阿里云部署与恢复", "备份在前，按清单覆盖代码；保留生产配置、人员资料、账号文件和数据库。")}
<dl class="environment">${model.environment.map(item => `<div class="environment-item"><dt>${e(item.name)}</dt><dd>${e(item.value)}</dd></div>`).join("")}</dl><div class="deploy-timeline">${model.deploymentSteps.map((step, index) => `<article class="deploy-step"><span class="step-number">0${index + 1}</span><div><h3>${e(step.title)}</h3><p>${e(step.description)}</p></div></article>`).join("")}</div><div class="release-note"><strong>本 HTML 的发布方式</strong>${e(model.releaseBoundary)}</div></section>
<section id="maintenance">${heading("09", "每次更新，维护同一份 HTML", "源码、结构化说明和更新记录共同生成页面；检查模式发现过期内容时返回失败。")}
<div class="maintenance-grid">${model.maintenance.map(item => `<article class="maintenance-card"><h3>${e(item.title)}</h3><p>${e(item.description)}</p></article>`).join("")}</div><div class="maintenance-path"><code>代码 / source.json / updates</code><span aria-hidden="true">→</span><code>generate-architecture.cjs</code><span aria-hidden="true">→</span><code>${OUTPUT}</code><span aria-hidden="true">→</span><code>--check</code></div><h3 class="references-title">代码依据与维护入口</h3><div class="reference-list">${model.references.map(reference => `<div><code>${e(reference.path)}</code><span>${e(reference.description)}</span></div>`).join("")}</div></section>
<section id="history">${heading("10", "项目更新记录", "从 updates/YYYY-MM-DD.md 自动汇总，新的更新继续写入本页。")}
<div class="history-list">${model.updates.map((update, index) => `<details class="history-entry"${index === 0 ? " open" : ""}><summary><time datetime="${e(update.date)}">${e(update.date)}</time><strong>${e(update.title)}</strong></summary>${update.items.length ? `<ul>${list(update.items)}</ul>` : `<p class="history-path">详细记录见对应更新文件。</p>`}<p class="history-path">来源：<code>${e(update.path)}</code></p></details>`).join("")}</div></section>
<footer class="footer"><div>${e(model.systemName)} · 文档维护 ${e(model.updatedAt)}<br>公开源码指纹 <code title="${model.fingerprint}">${model.fingerprint.slice(0, 16)}</code> · ${model.sourceFiles.length} 个公开源文件 · 单文件离线文档</div><a class="back-top" href="#overview">返回顶部 ↑</a></footer>
</main></div>
<script id="architecture-data" type="application/json">${sourceJson}</script>
<script>
(function(){
  'use strict';
  var tabs=Array.from(document.querySelectorAll('[data-role]'));
  function showRole(tab,focus){tabs.forEach(function(item){var selected=item===tab;item.setAttribute('aria-selected',String(selected));item.tabIndex=selected?0:-1;document.getElementById('role-'+item.dataset.role).hidden=!selected;});if(focus)tab.focus();}
  tabs.forEach(function(tab,index){tab.addEventListener('click',function(){showRole(tab,false);});tab.addEventListener('keydown',function(event){var next=index;if(event.key==='ArrowRight')next=(index+1)%tabs.length;else if(event.key==='ArrowLeft')next=(index+tabs.length-1)%tabs.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=tabs.length-1;else return;event.preventDefault();showRole(tabs[next],true);});});
  var search=document.getElementById('moduleSearch'),cards=Array.from(document.querySelectorAll('.searchable'));
  function filterModules(){var query=search.value.trim().toLocaleLowerCase(),count=0;cards.forEach(function(card){var visible=card.dataset.search.toLocaleLowerCase().indexOf(query)!==-1;card.hidden=!visible;if(visible)count++;});document.getElementById('searchCount').textContent=query?'找到 '+count+' / '+cards.length+' 组模块':'共 '+cards.length+' 组模块';document.getElementById('emptyMessage').hidden=count!==0;}
  search.addEventListener('input',filterModules);
  document.getElementById('printButton').addEventListener('click',function(){window.print();});
  var printState;window.addEventListener('beforeprint',function(){printState={cards:cards.map(function(card){return card.hidden;}),details:Array.from(document.querySelectorAll('details')).map(function(detail){return detail.open;})};cards.forEach(function(card){card.hidden=false;});document.querySelectorAll('details').forEach(function(detail){detail.open=true;});document.getElementById('emptyMessage').hidden=true;});window.addEventListener('afterprint',function(){if(!printState)return;cards.forEach(function(card,index){card.hidden=printState.cards[index];});document.querySelectorAll('details').forEach(function(detail,index){detail.open=printState.details[index];});filterModules();printState=null;});
  if('IntersectionObserver' in window){var links=Array.from(document.querySelectorAll('.nav-link'));var observer=new IntersectionObserver(function(entries){entries.forEach(function(entry){if(entry.isIntersecting){links.forEach(function(link){var active=link.getAttribute('href')==='#'+entry.target.id;link.classList.toggle('active',active);if(active)link.setAttribute('aria-current','location');else link.removeAttribute('aria-current');});}});},{rootMargin:'-10% 0px -65% 0px',threshold:0});document.querySelectorAll('main section').forEach(function(section){observer.observe(section);});}
})();
</script>
</body>
</html>
`;
}

function generate(check = false) {
  const model = loadModel();
  const expected = render(model);
  const target = safeFile(OUTPUT);
  const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n") : null;
  if (check && current !== expected) {
    console.error("架构 HTML 已过期或缺失。更新架构事实与日志后运行 node scripts/generate-architecture.cjs");
    process.exitCode = 1;
  } else if (!check && current !== expected) {
    fs.writeFileSync(target, expected, "utf8");
    console.log("已更新 " + OUTPUT + " · " + model.fingerprint.slice(0, 16));
  } else {
    console.log("架构 HTML 与公开源码一致 · " + model.fingerprint.slice(0, 16));
  }
  return model.fingerprint;
}

try {
  let fingerprint = generate(args.includes("--check"));
  if (args.includes("--watch")) {
    console.log("持续检查公开源码，发现变更后重新生成；Ctrl+C 退出。");
    const timer = setInterval(() => {
      try {
        const next = loadModel().fingerprint;
        if (next !== fingerprint) fingerprint = generate();
      } catch (error) { console.error(error.message); }
    }, 3000);
    process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
