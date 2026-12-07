#!/usr/bin/env node

/**
 * Supabase Database Restore Script
 * 
 * Restores tables from a backup directory.
 * 
 * ⚠️  WARNING: This will DELETE existing data and replace it with backup data!
 * 
 * Usage:
 *   node scripts/restore-supabase.js <backup-directory>
 * 
 * Example:
 *   node scripts/restore-supabase.js backups/supabase-backup-2026-07-16T07-46-00
 */

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Supabase configuration - service role key, NOT the anon key (see
// .kiro/specs/supabase-rls-hardening/ task 5). Every table's RLS
// policy now requires real household membership (auth.uid()), which
// this script has no session for - the service role key bypasses RLS
// by design, which is what lets a restore actually write every row.
// Never hardcoded, never committed - loaded from the project root
// .env (gitignored). Get it from the Supabase dashboard: Settings >
// API > service_role secret key.
const SUPABASE_URL = 'https://qkvcwngwatfkhmjhzwvu.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ Missing SUPABASE_SERVICE_ROLE_KEY in .env - get it from the Supabase dashboard (Settings > API > service_role secret key) and add it to the project root .env file.');
  process.exit(1);
}

// Initialize Supabase client
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

async function askConfirmation(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === 'yes');
    });
  });
}

async function restoreTable(tableName, backupDir) {
  try {
    console.log(`\n🔄 Restoring table: ${tableName}`);
    
    const filename = path.join(backupDir, `${tableName}.json`);
    
    if (!fs.existsSync(filename)) {
      console.log(`   ⚠️  Backup file not found: ${tableName}.json (skipping)`);
      return { success: false, count: 0 };
    }

    const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
    
    if (!data || data.length === 0) {
      console.log(`   ℹ️  Table ${tableName} was empty in backup (skipping)`);
      return { success: true, count: 0 };
    }

    console.log(`   🗑️  Deleting existing rows in ${tableName}...`);
    const { error: deleteError } = await supabase
      .from(tableName)
      .delete()
      .neq('id', '00000000-0000-0000-0000-000000000000'); // Delete all rows

    if (deleteError) {
      console.error(`   ❌ Error deleting from ${tableName}:`, deleteError.message);
      return { success: false, count: 0 };
    }

    console.log(`   📥 Inserting ${data.length} rows into ${tableName}...`);
    const { error: insertError } = await supabase
      .from(tableName)
      .insert(data);

    if (insertError) {
      console.error(`   ❌ Error inserting into ${tableName}:`, insertError.message);
      return { success: false, count: 0 };
    }

    console.log(`   ✅ Restored ${data.length} rows to ${tableName}`);
    return { success: true, count: data.length };
  } catch (error) {
    console.error(`   ❌ Exception restoring ${tableName}:`, error.message);
    return { success: false, count: 0 };
  }
}

async function main() {
  const backupDir = process.argv[2];

  if (!backupDir) {
    console.error('❌ Error: Please provide a backup directory path');
    console.log('\nUsage:');
    console.log('  node scripts/restore-supabase.js <backup-directory>');
    console.log('\nExample:');
    console.log('  node scripts/restore-supabase.js backups/supabase-backup-2026-07-16T07-46-00');
    process.exit(1);
  }

  const fullBackupPath = path.resolve(backupDir);

  if (!fs.existsSync(fullBackupPath)) {
    console.error(`❌ Error: Backup directory not found: ${fullBackupPath}`);
    process.exit(1);
  }

  // Read manifest
  const manifestPath = path.join(fullBackupPath, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`❌ Error: manifest.json not found in backup directory`);
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  console.log('⚠️  SUPABASE RESTORE WARNING ⚠️');
  console.log('===============================');
  console.log('This will DELETE all current data and replace it with backup data!');
  console.log('');
  console.log(`📁 Backup directory: ${fullBackupPath}`);
  console.log(`📅 Backup created: ${manifest.backup_date_readable}`);
  console.log(`📊 Tables to restore: ${manifest.tables.length}`);
  console.log(`📦 Total rows: ${manifest.total_rows}`);
  console.log('');

  const confirmed = await askConfirmation('Are you SURE you want to proceed? (type "yes" to confirm): ');

  if (!confirmed) {
    console.log('\n❌ Restore cancelled by user');
    process.exit(0);
  }

  console.log('\n🚀 Starting Supabase Restore');
  console.log('============================');

  const results = [];
  for (const tableInfo of manifest.tables) {
    const result = await restoreTable(tableInfo.table, fullBackupPath);
    results.push({
      table: tableInfo.table,
      success: result.success,
      count: result.count,
    });
  }

  // Summary
  console.log('\n============================');
  console.log('✅ Restore Complete!');
  console.log('============================');
  console.log(`✅ Successful tables: ${results.filter(r => r.success).length}/${results.length}`);
  console.log(`📊 Total rows restored: ${results.reduce((sum, r) => sum + r.count, 0)}`);
  
  const failed = results.filter(r => !r.success);
  if (failed.length > 0) {
    console.log(`\n❌ Failed tables: ${failed.length}`);
    failed.forEach(f => console.log(`   - ${f.table}`));
  }
}

// Run the restore
main().catch(error => {
  console.error('\n💥 Restore failed with error:', error);
  process.exit(1);
});
