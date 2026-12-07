#!/usr/bin/env node

/**
 * Supabase Database Backup Script
 * 
 * Exports all tables from Supabase to JSON files with timestamps.
 * Run before testing to ensure you have a recovery point.
 * 
 * Usage:
 *   node scripts/backup-supabase.js
 */

import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Supabase configuration - service role key, NOT the anon key (see
// .kiro/specs/supabase-rls-hardening/ task 5). Every table's RLS
// policy now requires real household membership (auth.uid()), which
// this script has no session for - the service role key bypasses RLS
// by design, which is what lets a backup actually see every row.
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

// Tables to backup (in order, respecting foreign key dependencies).
// households/household_members/saved_places/location_periods/
// household_location_settings were added after this list was first
// written (see .kiro/specs/supabase-rls-hardening/ and
// .kiro/specs/family-location-tracking/) - included here so a backup
// taken before an RLS policy change actually covers every table that
// change will touch, not just the ones that existed when this script
// was first written.
const TABLES = [
  'households',
  'household_members',
  'child_profiles',
  'relationship_persons',
  'events',
  'diary_entries',
  'photos',
  'documents',
  'conversation_sessions',
  'glossary_terms',
  'behaviors',
  'rewards',
  'point_events',
  'voice_log_corrections',
  'insights',
  'strategies',
  'saved_places',
  'location_periods',
  'household_location_settings',
];

// Create backup directory with timestamp
const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
const backupDir = path.join(__dirname, '../backups', `supabase-backup-${timestamp}`);

async function createBackupDirectory() {
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
    console.log(`📁 Created backup directory: ${backupDir}`);
  }
}

// Supabase caps a single request's result at this many rows regardless
// of how many actually match the query - confirmed directly against
// this project: `events` has 1373 real rows, and an un-paginated
// .select() silently returned only 1000 of them, with no error and no
// warning (count: 'exact' still reported the true 1373, but the data
// array itself was truncated). Any table that grows past this needs
// pagination or a backup silently loses rows.
const PAGE_SIZE = 1000;

async function backupTable(tableName) {
  try {
    console.log(`\n🔄 Backing up table: ${tableName}`);

    // Loop with .range() until a page comes back shorter than
    // PAGE_SIZE (or empty), so every table backs up completely
    // regardless of size, instead of silently stopping at the first
    // PAGE_SIZE rows.
    let allRows = [];
    let page = 0;
    let totalCount = null;
    while (true) {
      const from = page * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;
      const { data, error, count } = await supabase
        .from(tableName)
        .select('*', { count: 'exact' })
        .range(from, to);

      if (error) {
        console.error(`   ❌ Error backing up ${tableName}:`, error.message);
        return { success: false, count: 0 };
      }

      if (totalCount === null) totalCount = count;
      allRows = allRows.concat(data || []);

      if (!data || data.length < PAGE_SIZE) break;
      page++;
    }

    if (totalCount !== null && allRows.length !== totalCount) {
      console.warn(`   ⚠️  Expected ${totalCount} rows but fetched ${allRows.length} for ${tableName} - backup may be incomplete.`);
    }

    const filename = path.join(backupDir, `${tableName}.json`);
    fs.writeFileSync(filename, JSON.stringify(allRows, null, 2));

    console.log(`   ✅ Backed up ${allRows.length} rows to ${tableName}.json${page > 0 ? ` (${page + 1} pages)` : ''}`);
    return { success: true, count: allRows.length };
  } catch (error) {
    console.error(`   ❌ Exception backing up ${tableName}:`, error.message);
    return { success: false, count: 0 };
  }
}

async function createManifest(results) {
  const manifest = {
    backup_timestamp: new Date().toISOString(),
    backup_date_readable: new Date().toLocaleString(),
    supabase_url: SUPABASE_URL,
    tables: results,
    total_rows: results.reduce((sum, r) => sum + r.count, 0),
    successful_tables: results.filter(r => r.success).length,
    failed_tables: results.filter(r => !r.success).length,
  };

  const manifestPath = path.join(backupDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`\n📋 Created manifest: manifest.json`);
  
  return manifest;
}

async function main() {
  console.log('🚀 Starting Supabase Backup');
  console.log('============================');
  console.log(`📅 Timestamp: ${new Date().toLocaleString()}`);
  console.log(`🌐 Supabase URL: ${SUPABASE_URL}`);
  console.log(`📊 Tables to backup: ${TABLES.length}`);

  // Create backup directory
  await createBackupDirectory();

  // Backup each table
  const results = [];
  for (const tableName of TABLES) {
    const result = await backupTable(tableName);
    results.push({
      table: tableName,
      success: result.success,
      count: result.count,
    });
  }

  // Create manifest
  const manifest = await createManifest(results);

  // Summary
  console.log('\n============================');
  console.log('✅ Backup Complete!');
  console.log('============================');
  console.log(`📁 Location: ${backupDir}`);
  console.log(`📊 Total rows backed up: ${manifest.total_rows}`);
  console.log(`✅ Successful tables: ${manifest.successful_tables}/${TABLES.length}`);
  
  if (manifest.failed_tables > 0) {
    console.log(`❌ Failed tables: ${manifest.failed_tables}`);
    console.log('\n⚠️  Some tables failed to backup. Check errors above.');
  } else {
    console.log('\n🎉 All tables backed up successfully!');
  }

  console.log('\n💡 To restore from this backup:');
  console.log(`   1. Keep this folder safe: ${backupDir}`);
  console.log(`   2. Use Supabase dashboard to manually restore if needed`);
  console.log(`   3. Or use the restore script (if available)`);
}

// Run the backup
main().catch(error => {
  console.error('\n💥 Backup failed with error:', error);
  process.exit(1);
});
