/**
 * server/store.js — 极简 JSON 状态存储（原子写：tmp + rename）
 * 仅保存运行时可变状态：台账版本/升版历史、海上班次余量、检修工单。
 * 机组静态属性（名称、位置、禁停锁、故障谱型）始终以 shared/fleet.js 既定参数为准。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export class JsonStore {
  constructor(file, initial) {
    this.file = file;
    if (file) mkdirSync(dirname(file), { recursive: true });
    if (file && existsSync(file)) {
      try {
        this.data = JSON.parse(readFileSync(file, 'utf8'));
        // 与初始结构做浅合并，补齐新增字段
        const base = initial();
        this.data = { ...base, ...this.data };
        this.data.ledger = { ...base.ledger, ...(this.data.ledger ?? {}) };
        this.data.shifts = { ...base.shifts, ...(this.data.shifts ?? {}) };
        if (!Array.isArray(this.data.orders)) this.data.orders = base.orders;
        if (typeof this.data.orderSeq !== 'number') this.data.orderSeq = base.orderSeq;
      } catch (err) {
        console.warn(`[wf-store] 状态文件解析失败，重新播种: ${err.message}`);
        this.data = initial();
      }
    } else {
      this.data = initial();
    }
  }

  save() {
    if (!this.file) return;
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.file);
  }
}
