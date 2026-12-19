import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Text } from 'react-native-paper';
import { useFocusEffect } from 'expo-router';
import * as NetInfo from '@react-native-community/netinfo';
import Constants from 'expo-constants';
import { useProfile } from '../../contexts/ProfileContext';
import { ProfileHeader } from '../../components/ProfileHeader';
import { databaseService } from '../../services/database';
import { fetchAllEvents, computeDayAnalytics, formatDayAnalyticsForPrompt } from '../../services/day-analytics-service';
import { ConversationSession, ConversationTurn, Document, Event } from '../../models';
import { colors, spacing, radius, typography, shadows } from '../../constants/theme';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

// Helper component to render AI responses - cards when appropriate, prose otherwise
interface ResponseSectionProps {
  content: string;
}

interface InsightCard {
  emoji: string;
  title: string;
  frequency: string;
  content: string;
}

interface ParsedResponse {
  type: 'cards' | 'prose';
  confidence?: string;
  leadIn?: string;
  cards?: InsightCard[];
  closing?: string;
  content?: string;
}

// Renders inline **bold** markdown as real bold Text spans instead of
// leaving literal asterisks in the output - OpenAI responses consistently
// use ** for emphasis (document names, key phrases, list labels) and with
// no parsing at all those asterisks were rendered to the user verbatim,
// which read as a formatting bug rather than emphasis.
function renderInlineMarkdown(text: string, keyPrefix: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g).filter(p => p.length > 0);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <Text key={`${keyPrefix}-b${idx}`} style={styles.boldInline}>
          {part.slice(2, -2)}
        </Text>
      );
    }
    return part;
  });
}

// Splits prose into paragraphs on blank lines and gives numbered/bulleted
// list items their own visually-weighted leading marker (accent-colored,
// bold) plus spacing between items, instead of a single run-on Text block
// where "1." and "2." were just plain characters with no visual hierarchy.
function renderMarkdownBlocks(text: string, baseStyle: any, keyPrefix: string): React.ReactNode[] {
  const paragraphs = text.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);
  return paragraphs.map((para, idx) => {
    const listMatch = para.match(/^(\d+\.|[-*])\s+([\s\S]*)/);
    const spacingStyle = idx > 0 ? styles.paragraphSpacing : undefined;
    if (listMatch) {
      const [, marker, rest] = listMatch;
      const displayMarker = /^\d+\.$/.test(marker) ? marker : '•';
      return (
        <Text key={`${keyPrefix}-${idx}`} style={[baseStyle, spacingStyle]}>
          <Text style={styles.listMarker}>{displayMarker} </Text>
          {renderInlineMarkdown(rest, `${keyPrefix}-${idx}`)}
        </Text>
      );
    }
    return (
      <Text key={`${keyPrefix}-${idx}`} style={[baseStyle, spacingStyle]}>
        {renderInlineMarkdown(para, `${keyPrefix}-${idx}`)}
      </Text>
    );
  });
}

function AIResponse({ content }: ResponseSectionProps) {
  const [expandedCards, setExpandedCards] = useState<Set<number>>(new Set());
  
  const toggleCard = (index: number) => {
    const newSet = new Set(expandedCards);
    if (newSet.has(index)) {
      newSet.delete(index);
    } else {
      newSet.add(index);
    }
    setExpandedCards(newSet);
  };
  
  // Parse AI response to detect structured format - memoized to prevent re-parsing on every render
  const parseResponse = React.useMemo(() => (text: string): ParsedResponse => {
    // Split but DON'T filter empty lines yet - we need them to separate paragraphs
    const allLines = text.split('\n').map(l => l.trim());
    const lines = allLines.filter(l => l.length > 0); // Non-empty lines for parsing structure
    
    // Look for confidence badge (first line pattern)
    let confidence: string | undefined;
    let startIdx = 0;
    
    if (lines[0]?.toLowerCase().includes('confidence') || lines[0]?.toLowerCase().includes('based on')) {
      confidence = lines[0];
      startIdx = 1;
    }
    
    // Try to find cards
    const cards: InsightCard[] = [];
    let leadIn: string | undefined;
    let closing: string | undefined;
    let i = startIdx;
    
    // Collect lead-in (text before first card)
    const leadInLines: string[] = [];
    while (i < lines.length) {
      const line = lines[i];
      const emojiMatch = line.match(/^([^\w\s]+)\s+(.+)/);
      if (emojiMatch && line.length > 3 && line.length < 100) {
        break;
      }
      leadInLines.push(line);
      i++;
    }
    
    if (leadInLines.length > 0) {
      leadIn = leadInLines.join(' ');
    }
    
    // Parse cards - track where last card ends
    let lastCardEndIndex = i;
    while (i < lines.length) {
      const line = lines[i];
      
      // Look for emoji + title pattern
      const emojiMatch = line.match(/^([^\w\s]+)\s+(.+)/);
      if (emojiMatch && line.length > 3 && line.length < 100) {
        const emoji = emojiMatch[1];
        const title = emojiMatch[2];
        i++;
        
        // Next line should be frequency
        let frequency = '';
        if (i < lines.length && !lines[i].match(/^([^\w\s]+)\s+(.+)/)) {
          const freqLine = lines[i];
          if (freqLine.match(/^(Very Common|Frequently Observed|Occasional|Strong Pattern|Worth Monitoring|Emerging Pattern)/i)) {
            frequency = freqLine;
            i++;
          }
        }
        
        // Collect content lines - but stop if we hit potential closing text
        const contentLines: string[] = [];
        while (i < lines.length) {
          const nextLine = lines[i];
          
          // Check if this is the start of another card
          const nextEmojiMatch = nextLine.match(/^([^\w\s]+)\s+(.+)/);
          if (nextEmojiMatch && nextLine.length > 3 && nextLine.length < 100) {
            break;
          }
          
          // Stop if we've collected enough content AND the next line looks like a closing
          // Closings typically start with certain words and are not part of card content
          if (contentLines.length > 10) { // Check after we have some content
            const closingStarters = [
              /^Understanding/i,
              /^Each /i,
              /^With /i,
              /^These /i,
              /^By recognizing/i,
              /^Recognizing/i,
              /^This /i,
              /^Remember/i,
              /^Keep in mind/i,
            ];
            if (closingStarters.some(pattern => pattern.test(nextLine))) {
              // Stop card content - found closing
              break;
            }
          }
          
          contentLines.push(nextLine);
          i++;
        }
        
        // Join content as single paragraph (no sentence splitting to avoid weird indents)
        if (contentLines.length > 0) {
          const fullContent = contentLines.join(' ');
          
          // Check if the content contains a closing paragraph embedded at the end
          // Look for closing patterns in the full content
          const closingPatterns = [
            /Understanding these patterns/i,
            /These patterns offer/i,
            /By recognizing/i,
            /With (?:consistent|targeted|support)/i,
            /Each (?:pattern|identified|observation)/i,
          ];
          
          let cardContent = fullContent;
          let embeddedClosing: string | undefined;
          
          // Try to split on closing pattern
          for (const pattern of closingPatterns) {
            const match = fullContent.match(pattern);
            if (match && match.index !== undefined) {
              // Found a closing pattern - split here
              cardContent = fullContent.substring(0, match.index).trim();
              embeddedClosing = fullContent.substring(match.index).trim();
              break;
            }
          }
          
          cards.push({
            emoji,
            title,
            frequency,
            content: cardContent,
          });
          
          // If we found embedded closing, save it for later
          if (embeddedClosing && !closing) {
            closing = embeddedClosing;
          }
          
          lastCardEndIndex = i;
        } else if (frequency) {
          cards.push({
            emoji,
            title,
            frequency,
            content: '',
          });
          lastCardEndIndex = i;
        }
        
        continue;
      }
      
      i++;
    }
    
    // Collect closing text (everything after last card)
    if (cards.length >= 2 && lastCardEndIndex < lines.length) {
      const closingLines = lines.slice(lastCardEndIndex);
      
      // Filter out empty lines and join
      const nonEmptyClosing = closingLines.filter(l => l.trim().length > 0);
      if (nonEmptyClosing.length > 0) {
        closing = nonEmptyClosing.join(' ');
      }
    }
    
    // If we found 2+ cards, use card format
    if (cards.length >= 2) {
      return { 
        type: 'cards',
        confidence,
        leadIn,
        cards,
        closing,
      };
    }
    
    // Otherwise, render as prose
    return { type: 'prose', content: text };
  }, []);
  
  const parsed = React.useMemo(() => parseResponse(content), [content, parseResponse]);
  
  if (parsed.type === 'prose') {
    return (
      <View style={styles.proseContainer}>
        {renderMarkdownBlocks(parsed.content || '', styles.proseText, 'prose')}
      </View>
    );
  }
  
  // Helper to truncate content to exactly 10 lines based on visual wrapping
  const getTruncatedContent = (fullContent: string) => {
    // Use character count approximation for ~10 lines of text
    // At 15px font, ~40-45 chars per line, so 10 lines ≈ 450 chars
    const CHARS_PER_LINE = 45;
    const MAX_CHARS = CHARS_PER_LINE * 10;
    
    if (fullContent.length <= MAX_CHARS) return fullContent;
    
    // Truncate at word boundary near 10-line mark
    const truncated = fullContent.substring(0, MAX_CHARS);
    const lastSpace = truncated.lastIndexOf(' ');
    return (lastSpace > 0 ? truncated.substring(0, lastSpace) : truncated) + '...';
  };
  
  const needsTruncation = (content: string) => {
    return content.length > 450; // ~10 lines worth of characters
  };
  
  return (
    <View style={styles.structuredResponse}>
      {/* Lead-in Summary - show first to get to insights faster */}
      {parsed.leadIn && (
        <Text style={styles.leadInText}>{renderInlineMarkdown(parsed.leadIn, 'leadin')}</Text>
      )}
      
      {/* Insight Cards - the hero of the response */}
      <View style={styles.cardsContainer}>
        {parsed.cards?.map((card, idx) => {
          const isExpanded = expandedCards.has(idx);
          const shouldTruncate = needsTruncation(card.content);
          const displayContent = isExpanded ? card.content : getTruncatedContent(card.content);
          
          return (
            <TouchableOpacity 
              key={idx} 
              style={styles.insightCard}
              onPress={() => shouldTruncate && toggleCard(idx)}
              activeOpacity={shouldTruncate ? 0.7 : 1}
            >
              <View style={styles.cardTopRow}>
                <View style={styles.insightCardHeader}>
                  <Text style={styles.insightEmoji}>{card.emoji}</Text>
                  <Text style={styles.insightTitle}>{card.title}</Text>
                </View>
                {card.frequency && (
                  <View style={styles.frequencyBadge}>
                    <Text style={styles.frequencyText}>{card.frequency.toUpperCase()}</Text>
                  </View>
                )}
              </View>
              {card.content && (
                <>
                  <Text style={styles.insightContent}>{renderInlineMarkdown(displayContent, `card-${idx}`)}</Text>
                  {shouldTruncate && (
                    <Text style={styles.expandHint}>
                      {isExpanded ? '↑ Tap to collapse' : '↓ Tap for details'}
                    </Text>
                  )}
                </>
              )}
            </TouchableOpacity>
          );
        })}
      </View>
      
      {/* Closing Insight */}
      {parsed.closing && (
        <Text style={styles.closingText}>{renderInlineMarkdown(parsed.closing, 'closing')}</Text>
      )}
      
      {/* Confidence Badge - blue banner at bottom as provenance */}
      {parsed.confidence && (
        <View style={styles.confidenceBadge}>
          <Text style={styles.confidenceText}>{parsed.confidence}</Text>
        </View>
      )}
    </View>
  );
}

export default function ConversationScreen() {
  const insets = useSafeAreaInsets();
  const scrollViewRef = useRef<ScrollView>(null);
  const { activeProfile: profile, profilePhotoUri } = useProfile();
  const [isOnline, setIsOnline] = useState(true);
  const [activeSession, setActiveSession] = useState<ConversationSession | null>(null);
  const [archivedSessions, setArchivedSessions] = useState<ConversationSession[]>([]);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [selectedDocIds, setSelectedDocIds] = useState<Set<string>>(new Set());
  const [recentQueries, setRecentQueries] = useState<string[]>([]);
  const [queryInput, setQueryInput] = useState('');
  const [isThinking, setIsThinking] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  // Starts true (not false): the active profile isn't resolved from context
  // synchronously on first render, so without this the "No profile
  // selected" placeholder below briefly flashes on every mount while
  // initializeData() is still fetching, even when a profile exists.
  const [isInitializing, setIsInitializing] = useState(true);

  // Get actual child profile ID from the app-wide active profile
  const childProfileId = profile?.id || 'default-profile-id';

  const [isLoadingSession, setIsLoadingSession] = useState(false);
  const [pendingSession, setPendingSession] = useState<ConversationSession | null>(null);

  useEffect(() => {
    // When a pending session is set, update activeSession and close the archived view
    if (pendingSession) {
      console.log('[DEBUG] pendingSession useEffect triggered', {
        pendingSessionId: pendingSession.id,
        pendingSessionTurnCount: pendingSession.turns.length
      });
      
      setActiveSession(pendingSession);
      
      console.log('[DEBUG] activeSession updated, waiting 50ms before closing archived view');
      
      // Wait for state to settle before closing archived view
      setTimeout(() => {
        console.log('[DEBUG] Closing archived view and clearing loading state');
        setShowArchived(false);
        setIsLoadingSession(false);
        setPendingSession(null);
      }, 50);
    }
  }, [pendingSession]);

  useEffect(() => {
    // Re-run whenever the app-wide active profile changes (including
    // switching children), not just once on mount.
    initializeData();

    // Check network connectivity
    const unsubscribe = NetInfo.addEventListener(state => {
      setIsOnline(state.isConnected ?? false);
    });

    return () => unsubscribe();
  }, [profile?.id]);

  const initializeData = async () => {
    try {
      // (isInitializing is cleared in the finally block below - this
      // function is also called later, after archiving/deleting a session,
      // when profile is already set and isInitializing is already false,
      // so clearing it again there is a harmless no-op.)
      if (profile) {
        const loadedProfile = profile;

      // Load all sessions
      const sessions = await databaseService.getConversationSessions(loadedProfile.id);

      // Find or create active session (non-archived)
      let active = sessions.find(s => !s.archived);
      if (!active) {
        // Create new active session
        active = {
          id: `session-${Date.now()}`,
          childProfileId: loadedProfile.id,
          turns: [],
          createdAt: new Date(),
          lastActivityAt: new Date(),
          archived: false,
        };
        await databaseService.createConversationSession(active);
      }
      setActiveSession(active);

      // Load archived sessions
      const archived = sessions.filter(s => s.archived);
      setArchivedSessions(archived);

      // Load documents
      const docs = await databaseService.getDocumentsByProfile(loadedProfile.id);
      
      // Show all documents in UI
      setDocuments(docs);
      
      // Select ALL docs by default (user preference)
      setSelectedDocIds(new Set(docs.map(d => d.id)));

      // Load recent queries from all sessions
      const allQueries = sessions
        .flatMap(s => s.turns)
        .filter(t => t.role === 'user')
        .map(t => t.content)
        .slice(0, 3);
      setRecentQueries(allQueries);
      }
    } catch (error) {
      console.error('Failed to initialize data:', error);
    } finally {
      setIsInitializing(false);
    }
  };

  const handleSaveConversation = async () => {
    if (!activeSession || activeSession.turns.length === 0) return;

    try {
      // If session is already archived, don't save again - just create new session
      if (activeSession.archived) {
        // Already archived, just creating new session
      } else {
        // Archive current session
        const title = activeSession.turns[0]?.content.slice(0, 50) || 'Untitled';
        const archivedSession: ConversationSession = {
          ...activeSession,
          archived: true,
          title,
        };
        await databaseService.saveConversationSession(archivedSession);
      }

      // Create new active session
      const newSession: ConversationSession = {
        id: `session-${Date.now()}`,
        childProfileId,
        turns: [],
        createdAt: new Date(),
        lastActivityAt: new Date(),
        archived: false,
      };
      await databaseService.createConversationSession(newSession);
      setActiveSession(newSession);

      // Reload archived sessions to refresh the list
      await initializeData();
    } catch (error) {
      console.error('Failed to save conversation:', error);
    }
  };
  const handleNewConversation = async () => {
    if (!isOnline) return;

    try {
      // Create new active session (replaces current one)
      const newSession: ConversationSession = {
        id: `session-${Date.now()}`,
        childProfileId,
        turns: [],
        createdAt: new Date(),
        lastActivityAt: new Date(),
        archived: false,
      };
      await databaseService.createConversationSession(newSession);
      setActiveSession(newSession);
    } catch (error) {
      console.error('Failed to create new conversation:', error);
    }
  };

  const handleSubmitQuery = async () => {
    // profile (activeProfile from useProfile()) can genuinely be null
    // (no child profile created yet) - this function builds a prompt
    // referencing profile.displayName further below, so bail out here
    // the same way the other early-return conditions already do, rather
    // than letting that reference throw once it's reached.
    if (!queryInput.trim() || !isOnline || !activeSession || !profile) return;

    const query = queryInput.trim();
    setQueryInput('');
    setIsThinking(true);

    try {
      // Add user turn
      const userTurn: ConversationTurn = {
        role: 'user',
        content: query,
        timestamp: new Date(),
      };

      const updatedSession = {
        ...activeSession,
        turns: [...activeSession.turns, userTurn],
        lastActivityAt: new Date(),
      };
      setActiveSession(updatedSession);
      await databaseService.saveConversationSession(updatedSession);

      // Scroll to show user's question
      setTimeout(() => scrollViewRef.current?.scrollToEnd({ animated: true }), 100);

      // Get real data for context. fetchAllEvents (not a plain
      // databaseService.getEvents({ childProfileId }) call) paginates
      // past Supabase's silent 1,000-row default cap - confirmed this
      // was actively truncating real data (1,196 real events, 1,000
      // returned, the 196 missing ones being the MOST RECENT since the
      // underlying query sorts oldest-first). The OLD code then also
      // took .slice(0, 50) of that already-truncated, oldest-first
      // list - so "RECENT LOGGED EVENTS" below was actually built from
      // roughly the 50 OLDEST events in the entire history. Both bugs
      // combined are the confirmed root cause of a real wrong answer
      // (asked "what percent of tough days are on weekends," got a
      // confidently wrong number computed over that stale slice).
      const allEvents = await fetchAllEvents(childProfileId);

      // Verified, code-computed statistics - see day-analytics-service.ts.
      // For ANY count/percentage/aggregate question (tough days, weekend
      // breakdown, travel-day correlation, etc.), the model is instructed
      // below to use ONLY these numbers, never to tally/count the raw
      // event list itself - LLMs are well known to be unreliable at
      // counting many items embedded in free text, which is exactly what
      // produced the wrong answer this is fixing.
      const dayAnalytics = await computeDayAnalytics(allEvents, childProfileId);
      const dayAnalyticsBlock = formatDayAnalyticsForPrompt(dayAnalytics);

      // Most RECENT events (by actual timestamp, descending) for
      // qualitative/narrative questions - fetchAllEvents's underlying
      // query sorts oldest-first, so this is sorted here rather than
      // just re-slicing the fetched order, which was the bug being fixed
      // above.
      const recentEvents = [...allEvents].sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime()).slice(0, 50);
      const eventSummary = recentEvents.map((e: Event) => {
        const date = e.timestamp.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
        const time = e.timestamp.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        return `- ${date} ${time}: ${e.eventType}${e.notes ? ` — "${e.notes}"` : ''}${e.tags.length > 0 ? ` [tags: ${e.tags.join(', ')}]` : ''}`;
      }).join('\n');

      // Re-fetch documents fresh right before building context, instead of
      // relying on the `documents` state loaded once when this screen
      // mounted (in initializeData, keyed only on profile.id - it never
      // re-runs on focus or on a timer). A document uploaded while Chat
      // was already open (e.g. switching to Docs, uploading, then
      // switching straight back to Chat without leaving/remounting this
      // screen) would otherwise be invisible to every question asked in
      // that session - confirmed against a real conversation where the AI
      // itself reported "3 uploaded documents" one minute after a 4th had
      // already been uploaded, then gave a generic non-answer to a
      // question specifically about that missing document's content.
      const freshDocs = await databaseService.getDocumentsByProfile(childProfileId);
      setDocuments(freshDocs);
      // Any newly-appeared document (not in the previous selectedDocIds
      // set) defaults to selected too, matching this screen's existing
      // "select all documents by default" behavior (see initializeData).
      const freshSelectedDocIds = new Set(selectedDocIds);
      for (const doc of freshDocs) {
        if (!documents.some(d => d.id === doc.id)) {
          freshSelectedDocIds.add(doc.id);
        }
      }
      setSelectedDocIds(freshSelectedDocIds);

      // Get selected documents
      const selectedDocs = freshDocs.filter(d => freshSelectedDocIds.has(d.id));
      
      console.log('📄 Documents available:', freshDocs.length);
      console.log('📄 Documents selected:', selectedDocs.length);
      selectedDocs.forEach(d => {
        console.log(`  - ${d.fileName}: extractedText length = ${d.extractedText?.length || 0}`);
      });
      
      // Split into ready vs. still-processing documents up front, rather
      // than folding a "[Text extraction pending]" placeholder inline
      // among real document content and hoping the model notices it -
      // that was easy for the model to skim past (same failure shape as
      // the voice-log ordering issue: a prose instruction buried among
      // louder content is unreliable). Pending docs get their own clearly
      // labeled section below (PENDING_DOCS_NOTE) instead, so a question
      // about one of them gets an honest "still processing" answer
      // instead of a confident-sounding non-answer.
      const readyDocs = selectedDocs.filter(d => d.extractedText && d.extractedText.length > 0);
      // "Not ready" used to mean one thing (extraction still running),
      // but there's a second, genuinely different case: extraction that
      // PERMANENTLY failed (extractionFailed === true - e.g. a scanned/
      // image-only PDF with no embedded text layer; this pipeline has no
      // OCR fallback, see backend/src/services/text-extraction.ts). A
      // failed document was being told to the model as "STILL
      // PROCESSING... check back in a moment" exactly like a genuinely
      // in-flight one - advice that can never come true for a permanent
      // failure, since nothing in the app ever retries it automatically.
      // Splitting these means the Parent gets told to actually DO
      // something (re-upload / check scan quality) instead of waiting
      // forever on a "check back shortly" that was never going to
      // resolve itself.
      const stillProcessingDocs = selectedDocs.filter(d => !(d.extractedText && d.extractedText.length > 0) && !d.extractionFailed);
      const failedDocs = selectedDocs.filter(d => d.extractionFailed);

      const docSummary = readyDocs
        .map(d => {
          const header = `--- ${d.documentType.toUpperCase()}${d.sourceProvider ? ` from ${d.sourceProvider}` : ''} (${d.fileName}) ---`;
          return `${header}\n${d.extractedText}`;
        })
        .join('\n\n');

      const pendingDocsNote = stillProcessingDocs.length > 0
        ? `\nSTILL PROCESSING (uploaded recently, content not yet extracted - do NOT guess at their content, tell the parent to check back in a moment instead): ${stillProcessingDocs.map(d => d.fileName).join(', ')}\n`
        : '';
      const failedDocsNote = failedDocs.length > 0
        ? `\nCOULD NOT BE READ (text extraction permanently failed for these - this will NOT resolve itself by waiting; tell the parent to try re-uploading, or that a clearer/text-based scan may be needed, rather than telling them to check back later): ${failedDocs.map(d => d.fileName).join(', ')}\n`
        : '';
      
      console.log('📄 Document summary length:', docSummary.length);
      console.log('📄 Still processing documents:', stillProcessingDocs.map(d => d.fileName).join(', ') || '(none)');
      console.log('📄 Failed documents:', failedDocs.map(d => d.fileName).join(', ') || '(none)');

      // Build conversation history
      const history = updatedSession.turns.slice(-6).map(t => `${t.role}: ${t.content}`).join('\n');

      // Two response modes, chosen by the model based on the question -
      // previously EVERY question was forced into the "insight cards"
      // format below, even direct/specific questions like "was my message
      // to the teacher neuro-affirming?" or plain yes/no questions. That
      // format has no way to just answer a direct question - it always
      // produces 2-4 generic pattern cards regardless of what was asked,
      // which read as a non-sequitur when the actual question wanted a
      // specific, direct answer. Confirmed against a real conversation
      // where a direct yes/no-style question got back an unrelated
      // generic "patterns" answer that didn't address the question at
      // all. DIRECT mode is a new option, not a replacement - open-ended
      // "what patterns/behaviors" questions should still get the cards
      // format, which is genuinely useful for those.
      const systemPrompt = `You are Attune, a developmental specialist who has been observing this child closely.

You have two response modes. Choose the one that fits the parent's actual question - do not default to PATTERN mode just because it's more detailed.

=== MODE 1: DIRECT ===
Use this when the question has a specific, answerable question - yes/no questions, questions about a specific document/event, "what should I do about X", "is Y true", etc.
Just answer the question directly and conversationally, in 2-5 sentences. Cite your source (a specific document or logged events) when you use one. No cards, no rigid sections, no confidence-statement line - just a direct, honest answer. Never announce which mode you picked or narrate your own reasoning (e.g. never write "This is a DIRECT question" or "I'll answer this directly") - go straight into the answer itself with no meta-commentary about how you're answering it.
If your answer has multiple distinct points (e.g. "top 3 things"), lead each one with one small, genuinely relevant emoji before its bolded label, the same way MODE 2's cards use an emoji per card - it should feel like a light visual anchor for scanning, not decoration on every sentence. Skip emoji entirely for short single-point answers where it would feel forced.
If the question references a specific document (by name, or a general reference like "my message to the teacher"), FIRST check whether that document's actual text appears under "UPLOADED DOCUMENT CONTENT" below - if it does, you HAVE its content and must use it; do not claim otherwise just because the question is phrased as "what's in X" or "what does X say" or "can you see X." Only say you lack access (e.g. "I don't have access to that document's content yet") if the document's content is genuinely absent from what's provided to you - i.e. it's listed under STILL PROCESSING (say it's still being processed, check back shortly) or COULD NOT BE READ (say its content could not be extracted, suggest re-uploading or a clearer scan - never "check back later" for this one, a permanent failure won't resolve itself) or isn't mentioned at all. Never fabricate a document's content, but never deny having content that is actually present either.

=== MODE 2: PATTERN ANALYSIS ===
Use this ONLY for genuinely open-ended questions about patterns, behaviors, or trends over time (e.g. "what social situations are challenging", "what patterns do you see").

**SECTION 1: CONFIDENCE STATEMENT**
High confidence based on [X] logged events and [Y] uploaded documents.

**SECTION 2: BLANK LINE**

**SECTION 3: LEAD-IN (1-2 sentences)**

**SECTION 4: BLANK LINE**

**SECTION 5: CARDS (2-4 cards, each with this structure):**
[EMOJI] [VERY SHORT TITLE - MAX 4 WORDS]
[FREQUENCY LABEL: VERY COMMON | FREQUENTLY OBSERVED | OCCASIONAL | STRONG PATTERN | WORTH MONITORING | EMERGING PATTERN]
[Full descriptive paragraph - make this substantial, 3-5 sentences of detailed observations]

[BLANK LINE between each card]

**SECTION 6: BLANK LINE**

**SECTION 7: CLOSING SUMMARY (MANDATORY - 2-3 SENTENCES)**
This MUST be present. It should offer perspective, support, or actionable guidance.
Start with words like "Understanding", "These patterns", "With support", "Each", "By recognizing"

EXAMPLE PATTERN-MODE OUTPUT:

High confidence based on 42 logged events and 3 uploaded documents.

Several patterns emerge from Robbie's recent weeks.

😟 Emotional Dysregulation
VERY COMMON
Robbie displays emotional dysregulation, particularly when faced with situations that feel unfair or when he experiences disappointment. Instances of aggression or tantrums have been logged when he perceives a lack of control over the situation, such as during a recent playdate where he felt slighted. Teaching him coping strategies for managing his emotions and providing a safe space to express his feelings can be beneficial in reducing these episodes.

👥 Social Challenges
FREQUENTLY OBSERVED
Robbie often struggles with social interactions, particularly in unstructured settings like recess or during group activities. He has been noted to misinterpret social cues, leading to conflicts with peers. His difficulty in understanding others' perspectives can result in aggressive behaviors and withdrawal during social engagements.

📅 Routine Preference
OCCASIONAL
Robbie shows a preference for routine and predictability in his daily activities. Changes to his schedule or unexpected events can trigger anxiety or behavioral responses. Maintaining consistent routines and providing advance notice of any changes can help him feel more secure.

Understanding these patterns can help you anticipate challenging moments and provide the support Robbie needs. With consistent observation and targeted strategies, many of these responses can be managed more effectively.

PATTERN-MODE REQUIREMENTS (only apply when you've chosen Mode 2):
1. Confidence line with EXACT numbers first
2. Titles must be 2-4 words MAXIMUM
3. Each card has frequency label on separate line
4. BLANK LINES between all sections
5. CLOSING SUMMARY AT THE END - NOT OPTIONAL - MUST BE PRESENT AFTER ALL CARDS`;

      const userPrompt = `CHILD PROFILE:
Name: ${profile.displayName}

DATA AVAILABLE:
- ${allEvents.length} logged events
- ${selectedDocs.length} uploaded documents${selectedDocs.length > 0 ? ` (${selectedDocs.map(d => d.fileName).join(', ')})` : ''}
${pendingDocsNote}${failedDocsNote}
${readyDocs.length > 0 && docSummary && docSummary.length > 100 ? `
UPLOADED DOCUMENT CONTENT (DETAILED ASSESSMENTS AND EVALUATIONS):
${docSummary}

` : ''}VERIFIED STATISTICS (computed in code from the complete, real event history - these numbers are exact, not estimated):
${dayAnalyticsBlock}

RECENT LOGGED EVENTS (the ${recentEvents.length} most recent, for color/detail/quotes - NOT a complete list, do not count or tally occurrences from this list):
${eventSummary || '(No events logged yet)'}

PARENT'S QUESTION: ${query}

IMPORTANT INSTRUCTIONS:
- First decide: is this a DIRECT question (specific, answerable) or a genuinely open-ended PATTERN question? Answer in the matching mode from the system prompt. Most questions - including yes/no questions, questions about a specific document, and "what should I do about X" - are DIRECT, not PATTERN. This decision is for you only - never state it in your response (do not write things like "This is a DIRECT question" or "Since this is an open-ended question..."). The parent should only ever see the answer itself, never your reasoning about which mode you picked.
- If the question asks for a COUNT, PERCENTAGE, or other aggregate number (e.g. "how many tough days", "what percent were on weekends", "how often does X happen") - answer ONLY using the VERIFIED STATISTICS block above. Never count, tally, or estimate from RECENT LOGGED EVENTS or any other text - that list is a recent sample, not the complete data, and manually counting items in a long list is not reliable. If VERIFIED STATISTICS doesn't contain the specific breakdown asked for (e.g. travel-day data when hasLocationData is false), say so honestly rather than estimating from the sample events.
- CRITICAL - SINGLE DOCUMENT RULE: If the question specifically names or describes one document (by exact name, partial name, document type, or a phrase like "the caregivers doc", "using the caregivers doc as a base", "what does the doc say", "was my message to the teacher..."), first match that reference against the actual filenames/types listed in "DATA AVAILABLE" above - do not assume it means whichever document happens to be largest, most detailed, or otherwise more prominent in UPLOADED DOCUMENT CONTENT. Then answer using ONLY that one matching document's content, and do not mention any other document anywhere in your response - not by filename, not by type, not in a closing "based on" or "see also" line - even if another document contains genuinely related or more detailed information. Naming a specific document is the parent's explicit scope for the answer; silently pulling in additional documents is a sourcing error, not a helpful addition. For example: if asked to answer "using the caregivers doc as a base," every sentence and every citation must come from the caregivers document alone - do not also cite a neuropsych assessment, an IEP, or any other document, even as a brief closing mention. If multiple documents could plausibly match the parent's description, ask them to clarify which one rather than guessing or blending several. If the matching document is listed under STILL PROCESSING above, tell the parent it was just uploaded and is still being processed, and to check back in a moment - do NOT guess at its content or answer as if you have it. If it's listed under COULD NOT BE READ, tell the parent its content could not be extracted and they may need to re-upload it or try a clearer scan - do NOT tell them to "check back later", since this will not resolve on its own.
- If the question asks about patterns, behaviors, or trends across everything (not naming or describing a specific document), use BOTH document content and logged events, and multiple documents may be cited together.
- Always cite your sources using the exact filename shown in parentheses in DATA AVAILABLE above (e.g., if DATA AVAILABLE lists "(some_file.docx)", cite it as "According to some_file.docx..." or "Based on logged events from..."). Do NOT cite a document by a title, heading, or name that appears inside its own text content, and do NOT cite it by just its document type (e.g. "the provider report") - always use the literal filename string from DATA AVAILABLE, verbatim, even if the document's own content uses a different title for itself.
- Before you finalize your answer, check it against the SINGLE DOCUMENT RULE above: if the parent named or described one specific document, does your draft answer mention, cite, or allude to any other document? If so, remove that reference and rewrite using only the named document's content.`;

      // Call OpenAI - API key comes from app.config.js extra at build time
      console.log('🔍 Looking for OpenAI API key...');
      console.log('   Constants.expoConfig?.extra:', JSON.stringify(Constants.expoConfig?.extra, null, 2));
      
      const apiKey = Constants.expoConfig?.extra?.EXPO_PUBLIC_OPENAI_API_KEY;
      
      if (!apiKey || apiKey === 'undefined' || apiKey === '') {
        console.error('❌ OpenAI API key not found or empty');
        console.error('   Value:', apiKey);
        throw new Error('OpenAI API key not configured. Build may need to be regenerated with app.config.js changes.');
      }
      
      console.log('✅ Using OpenAI API key:', apiKey.substring(0, 20) + '...');
      
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          // gpt-4o-mini retires 2027-01-14 - OpenAI's stated
          // replacement for GPT-4o/GPT-4o mini/GPT-4.1/GPT-4.1 mini is
          // gpt-6-luna. reasoning_effort: 'none' matches gpt-4o-mini's
          // actual (non-reasoning) behavior - gpt-6-luna defaults to
          // 'medium' reasoning otherwise, and OpenAI's own Chat
          // Completions docs require removing temperature/top_p/
          // top_logprobs whenever reasoning_effort isn't 'none' - this
          // call sets temperature, so 'none' is required for the
          // request to stay valid, not just for behavior parity.
          model: 'gpt-6-luna',
          reasoning_effort: 'none',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.7,
          // max_completion_tokens, NOT max_tokens - gpt-6-luna rejects
          // max_tokens outright (confirmed via a live 400 error:
          // "Unsupported parameter: 'max_tokens' is not supported with
          // this model. Use 'max_completion_tokens' instead.").
          max_completion_tokens: 800,  // Increased for document-heavy queries
        }),
      });

      if (!response.ok) {
        throw new Error(`OpenAI error: ${response.status}`);
      }

      const data = await response.json();
      const responseText = data.choices?.[0]?.message?.content ?? 'I couldn\'t generate a response.';

      // Add assistant turn
      const assistantTurn: ConversationTurn = {
        role: 'assistant',
        content: responseText,
        timestamp: new Date(),
      };

      const finalSession = {
        ...updatedSession,
        turns: [...updatedSession.turns, assistantTurn],
        lastActivityAt: new Date(),
      };
      setActiveSession(finalSession);
      await databaseService.saveConversationSession(finalSession);

      // Don't scroll - let user naturally read from where their eyes are
      // (at the "Attune" label that just appeared)
    } catch (error) {
      console.error('Failed to submit query:', error);
      // Add error turn
      const errorTurn: ConversationTurn = {
        role: 'assistant',
        content: 'Sorry, I had trouble processing that question. Please try again.',
        timestamp: new Date(),
      };
      const errorSession = {
        ...activeSession!,
        turns: [...activeSession!.turns, errorTurn],
        lastActivityAt: new Date(),
      };
      setActiveSession(errorSession);
      await databaseService.saveConversationSession(errorSession);
    } finally {
      setIsThinking(false);
    }
  };

  const toggleDocSelection = (docId: string) => {
    const newSet = new Set(selectedDocIds);
    if (newSet.has(docId)) {
      newSet.delete(docId);
    } else {
      newSet.add(docId);
    }
    setSelectedDocIds(newSet);
  };

  const handleLoadArchived = (session: ConversationSession) => {
    // Don't unarchive - just make it the active session for viewing
    // This allows users to browse multiple saved chats without deleting them
    setActiveSession(session);
    setShowArchived(false);
  };

  const handleDeleteArchived = async (sessionId: string) => {
    try {
      await databaseService.deleteConversationSession(sessionId);
      await initializeData();
    } catch (error) {
      console.error('Failed to delete session:', error);
    }
  };

  if (isInitializing) {
    return (
      <View style={styles.container}>
        <ProfileHeader
          emoji="💬"
          title="Chat"
        />
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={colors.accent} />
        </View>
      </View>
    );
  }

  if (!profile) {
    return (
      <View style={styles.container}>
        <ProfileHeader
          emoji="💬"
          title="Chat"
        />
        <View style={styles.placeholder}>
          <Text style={styles.placeholderIcon}>👤</Text>
          <Text style={styles.placeholderTitle}>No profile selected</Text>
          <Text style={styles.placeholderText}>Create a child profile in the Profile tab to get started.</Text>
        </View>
      </View>
    );
  }

  if (!isOnline) {
    return (
      <View style={styles.container}>
        <ProfileHeader
          emoji="💬"
          title="Chat"
          profileName={profile.displayName}
          profilePhotoUri={profilePhotoUri}
        />
        <View style={styles.placeholder}>
          <Text style={styles.placeholderIcon}>📡</Text>
          <Text style={styles.placeholderTitle}>Offline</Text>
          <Text style={styles.placeholderText}>
            Conversations require an internet connection. Please connect to the internet to chat with the AI assistant.
          </Text>
        </View>
      </View>
    );
  }

  const hasActiveTurns = activeSession && activeSession.turns.length > 0;
  const isActiveSessionArchived = activeSession?.archived === true;
  const canSaveConversation = hasActiveTurns && !isActiveSessionArchived;

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
    >
      <ProfileHeader
        emoji="💬"
        title="Chat"
        profileName={profile.displayName}
        profilePhotoUri={profilePhotoUri}
      />

      {/* Saved Chats View */}
      {showArchived ? (
        <View style={styles.archivedView}>
          <View style={styles.archivedHeader}>
            <TouchableOpacity onPress={() => setShowArchived(false)} style={styles.backButton}>
              <Text style={styles.backButtonText}>‹ Back</Text>
            </TouchableOpacity>
            <Text style={styles.archivedTitle}>Saved Chats</Text>
            <View style={{ width: 60 }} />
          </View>
          
          <ScrollView style={styles.archivedList}>
            {archivedSessions.length === 0 ? (
              <View style={styles.emptyArchived}>
                <Text style={styles.emptyArchivedIcon}>💬</Text>
                <Text style={styles.emptyArchivedText}>No saved chats yet</Text>
                <Text style={styles.emptyArchivedHint}>Save a conversation to view it here</Text>
              </View>
            ) : (
              archivedSessions.map((session) => (
                <View key={session.id} style={styles.archivedItem}>
                  <TouchableOpacity 
                    style={styles.archivedItemMain}
                    onPress={() => handleLoadArchived(session)}
                  >
                    <Text style={styles.archivedItemTitle} numberOfLines={1}>
                      {session.title || 'Untitled Conversation'}
                    </Text>
                    <Text style={styles.archivedItemDate}>
                      {session.createdAt instanceof Date 
                        ? session.createdAt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
                        : new Date(session.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
                    </Text>
                    <Text style={styles.archivedItemPreview} numberOfLines={2}>
                      {session.turns[0]?.content || 'Empty conversation'}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity 
                    style={styles.deleteButton}
                    onPress={() => handleDeleteArchived(session.id)}
                  >
                    <Text style={styles.deleteButtonText}>✕</Text>
                  </TouchableOpacity>
                </View>
              ))
            )}
          </ScrollView>
        </View>
      ) : (
        // Active Chat View
        <>
          {isLoadingSession ? (
            <View style={styles.loadingContainer}>
              <ActivityIndicator size="large" color={colors.accent} />
            </View>
          ) : (
            <>
          <ScrollView
            ref={scrollViewRef}
            style={styles.scrollView}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
          >
        {/* Conversation Turns */}
        {activeSession?.turns.map((turn, idx) => {
          const isUser = turn.role === 'user';
          const timestamp = turn.timestamp instanceof Date ? turn.timestamp : new Date(turn.timestamp);
          return (
            <View
              key={idx}
              style={[
                styles.turnContainer,
                isUser ? styles.turnContainerUser : styles.turnContainerAssistant
              ]}
            >
              <View style={[
                styles.turnBubble,
                isUser ? styles.turnBubbleUser : styles.turnBubbleAssistant
              ]}>
                {isUser ? (
                  <Text style={[styles.turnContent, styles.turnContentUser]}>{turn.content}</Text>
                ) : (
                  <AIResponse content={turn.content} />
                )}
              </View>
              <Text style={styles.turnTime}>{timestamp.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</Text>
            </View>
          );
        })}

        {/* Thinking Animation */}
        {isThinking && (
          <View style={[styles.turnContainer, styles.turnContainerAssistant]}>
            <Text style={styles.assistantLabel}>Attune</Text>
            <View style={[styles.turnBubble, styles.turnBubbleAssistant]}>
              <View style={styles.thinkingContainer}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={styles.thinkingText}>Thinking...</Text>
              </View>
            </View>
          </View>
        )}

        {/* Suggested Questions (only show when no conversation) */}
        {!hasActiveTurns && (
          <View style={styles.suggestionsSection}>
            <Text style={styles.suggestionsHeader}>Explore Attune</Text>
            
            {/* Quick prompts */}
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.suggestionScroller}>
              <TouchableOpacity style={styles.suggestionChip} onPress={() => setQueryInput('What are his verbal strengths?')}>
                <Text style={styles.suggestionChipText}>Verbal strengths</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.suggestionChip} onPress={() => setQueryInput('What sensory differences have I noticed?')}>
                <Text style={styles.suggestionChipText}>Sensory differences</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.suggestionChip} onPress={() => setQueryInput('What school accommodations help?')}>
                <Text style={styles.suggestionChipText}>School supports</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.suggestionChip} onPress={() => setQueryInput('What are common sleep patterns?')}>
                <Text style={styles.suggestionChipText}>Sleep patterns</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.suggestionChip} onPress={() => setQueryInput('How does he regulate emotions?')}>
                <Text style={styles.suggestionChipText}>Emotional regulation</Text>
              </TouchableOpacity>
            </ScrollView>
            
            {/* Popular questions section */}
            <View style={styles.popularSection}>
              <Text style={styles.popularHeader}>Popular questions</Text>
              <TouchableOpacity style={styles.popularItem} onPress={() => setQueryInput('What are common triggers?')}>
                <Text style={[styles.popularText, { fontFamily: 'Avenir-Oblique' }]}>What are common triggers?</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.popularItem} onPress={() => setQueryInput('What activities help him focus?')}>
                <Text style={[styles.popularText, { fontFamily: 'Avenir-Oblique' }]}>What activities help him focus?</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.popularItem} onPress={() => setQueryInput('How does he respond to transitions?')}>
                <Text style={[styles.popularText, { fontFamily: 'Avenir-Oblique' }]}>How does he respond to transitions?</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.popularItem} onPress={() => setQueryInput('What social situations are challenging?')}>
                <Text style={[styles.popularText, { fontFamily: 'Avenir-Oblique' }]}>What social situations are challenging?</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.popularItem} onPress={() => setQueryInput('What are his areas of strength?')}>
                <Text style={[styles.popularText, { fontFamily: 'Avenir-Oblique' }]}>What are his areas of strength?</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Bottom padding for keyboard */}
        <View style={{ height: 200 }} />
      </ScrollView>

      {/* Input Container - flows naturally from conversation */}
      <View style={styles.bottomSection}>
        <View style={[styles.inputContainer, { paddingBottom: insets.bottom }]}>
          <TextInput
            style={styles.input}
            placeholder="Ask about patterns, strengths, supports, or behaviors..."
            placeholderTextColor={colors.textMuted}
            value={queryInput}
            onChangeText={setQueryInput}
            multiline
            maxLength={500}
            editable={!isThinking}
          />
          <TouchableOpacity
            style={[styles.sendButton, (isThinking || !queryInput.trim()) && styles.sendButtonDisabled]}
            onPress={handleSubmitQuery}
            disabled={isThinking || !queryInput.trim()}
          >
            <Text style={styles.sendButtonText}>→</Text>
          </TouchableOpacity>
        </View>

        {/* Context & Actions Bar - below composer */}
        <View style={[styles.contextBar, { paddingBottom: insets.bottom + 8 }]}>
          <View style={styles.contextLeft}>
            <TouchableOpacity
              style={styles.contextButton}
              onPress={() => setShowArchived(true)}
            >
              <Text style={styles.contextButtonText}>📚 History</Text>
            </TouchableOpacity>
            {documents.length > 0 && (
              <View style={styles.contextInfo}>
                <Text style={styles.contextInfoText}>{documents.length} doc{documents.length > 1 ? 's' : ''} · Data connected</Text>
              </View>
            )}
          </View>

          <View style={styles.contextRight}>
            <TouchableOpacity
              style={[styles.contextButton, !canSaveConversation && styles.contextButtonDisabled]}
              onPress={handleSaveConversation}
              disabled={!canSaveConversation}
            >
              <Text style={[styles.contextButtonText, !canSaveConversation && styles.contextButtonTextDisabled]}>💾 Archive</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.contextButton}
              onPress={handleNewConversation}
            >
              <Text style={styles.contextButtonText}>+ New</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
        </>
          )}
        </>
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.bg,
  },
  placeholder: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.screenPadding * 2,
  },
  placeholderIcon: {
    fontSize: 48,
    marginBottom: 16,
  },
  placeholderTitle: {
    fontSize: 22,
    fontWeight: '600',
    color: colors.text,
    marginBottom: 10,
    letterSpacing: -0.3,
  },
  placeholderText: {
    fontSize: 16,
    color: colors.textDim,
    textAlign: 'center',
    lineHeight: 24,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    padding: spacing.screenPadding,
    paddingBottom: 40,
  },
  
  // Conversation bubbles - refined for premium AI product feel
  turnContainer: {
    marginBottom: 40, // More breathing room between turns
  },
  turnContainerUser: {
    alignItems: 'flex-end',
  },
  turnContainerAssistant: {
    alignItems: 'stretch',
    paddingHorizontal: 0,
  },
  turnBubble: {
    maxWidth: '100%',
    paddingHorizontal: 0,
    paddingVertical: 0,
  },
  turnBubbleUser: {
    backgroundColor: 'transparent',
    borderLeftWidth: 2,
    borderLeftColor: colors.sage,
    paddingLeft: 20,
    paddingVertical: 4,
    maxWidth: '92%',
  },
  turnBubbleAssistant: {
    backgroundColor: 'transparent',
    paddingLeft: 0,
    paddingVertical: 0,
  },
  turnContent: {
    fontSize: 17,
    lineHeight: 26,
    fontWeight: '400',
    letterSpacing: -0.3,
  },
  turnContentUser: {
    color: colors.text,
    fontSize: 17,
    lineHeight: 26,
    fontWeight: '500',
  },
  turnContentAssistant: {
    color: colors.text,
  },
  turnTime: {
    fontSize: 11,
    color: colors.textMuted,
    marginTop: 8,
    marginLeft: 0,
    fontWeight: '500',
    letterSpacing: 0.2,
  },
  
  // Prose fallback (for simple questions)
  proseContainer: {
    paddingVertical: 4,
  },
  proseText: {
    fontSize: 16,
    lineHeight: 24,
    color: colors.text,
    fontWeight: '400',
    letterSpacing: -0.2,
  },
  paragraphSpacing: {
    marginTop: 14,
  },
  boldInline: {
    fontWeight: '700',
    color: colors.text,
  },
  listMarker: {
    fontWeight: '700',
    color: colors.accent,
  },
  
  // Structured response container
  structuredResponse: {
    gap: 20,
  },
  
  // Lead-in summary text - first thing user sees
  leadInText: {
    fontSize: 17,
    lineHeight: 26,
    color: colors.text,
    fontWeight: '500',
    marginBottom: 4,
    letterSpacing: -0.3,
  },
  
  // Card format (for pattern/list questions) - the hero
  cardsContainer: {
    gap: 16,
  },
  insightCard: {
    backgroundColor: colors.card,
    borderRadius: 16,
    padding: 20,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    ...shadows.card,
  },
  cardTopRow: {
    flexDirection: 'column',
    gap: 10,
    marginBottom: 12,
  },
  insightCardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    flex: 1,
  },
  insightEmoji: {
    fontSize: 26,
    lineHeight: 26,
    marginTop: 2,
  },
  insightTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.text,
    letterSpacing: -0.4,
    flex: 1,
    flexWrap: 'wrap',
    lineHeight: 24,
  },
  frequencyBadge: {
    backgroundColor: colors.sageLight,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 8,
    alignSelf: 'flex-start',
  },
  frequencyText: {
    fontSize: 10,
    fontWeight: '700',
    color: colors.sage,
    letterSpacing: 0.6,
  },
  insightContent: {
    fontSize: 16,
    lineHeight: 24,
    color: colors.textDim,
    fontWeight: '400',
    letterSpacing: -0.2,
  },
  expandHint: {
    fontSize: 12,
    color: colors.textMuted,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 12,
    letterSpacing: 0.2,
  },
  
  // Closing insight text
  closingText: {
    fontSize: 16,
    lineHeight: 24,
    color: colors.textDim,
    fontWeight: '400',
    marginTop: 4,
    fontStyle: 'italic',
    letterSpacing: -0.2,
  },
  
  // Confidence Badge - blue banner at bottom as supporting provenance
  confidenceBadge: {
    backgroundColor: colors.accentLight,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    borderLeftWidth: 3,
    borderLeftColor: colors.accent,
    marginTop: 16,
  },
  confidenceText: {
    fontSize: 13,
    lineHeight: 19,
    color: colors.accent,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  // Small "Attune" label shown above the thinking indicator, matching
  // the app's other small-caps-style secondary labels (e.g.
  // suggestionsHeader/popularHeader below).
  assistantLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textMuted,
    letterSpacing: 0.3,
    marginBottom: 6,
  },
  thinkingContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 4,
  },
  thinkingText: {
    fontSize: 16,
    color: colors.textDim,
    fontWeight: '500',
    letterSpacing: -0.1,
  },

  // Suggestions section - refined blank state
  suggestionsSection: {
    marginTop: 24,
    marginBottom: 40,
  },
  suggestionsHeader: {
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: -0.1,
    color: colors.text,
    marginBottom: 16,
    marginLeft: 0,
  },
  suggestionScroller: {
    flexGrow: 0,
    marginBottom: 32,
  },
  suggestionChip: {
    paddingVertical: 11,
    paddingHorizontal: 18,
    borderRadius: 24,
    backgroundColor: colors.accentLight,
    borderWidth: 0,
    marginRight: 10,
  },
  suggestionChipText: {
    fontSize: 14,
    color: colors.accent,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  
  // Popular questions - helps users understand Attune's capabilities
  popularSection: {
    gap: 0,
  },
  popularHeader: {
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: -0.1,
    color: colors.text,
    marginBottom: 12,
    marginLeft: 0,
  },
  popularItem: {
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  popularText: {
    fontSize: 16,
    color: colors.text,
    fontWeight: '400',
    fontStyle: 'italic',
    letterSpacing: -0.2,
    lineHeight: 22,
  },

  // Bottom section - composer flows naturally, controls below
  bottomSection: {
    backgroundColor: colors.bg,
    borderTopWidth: 0,
  },
  
  inputContainer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    paddingHorizontal: spacing.screenPadding,
    paddingTop: 16,
    paddingBottom: 0,
    backgroundColor: 'transparent',
    gap: 12,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  input: {
    flex: 1,
    minHeight: 52,
    maxHeight: 120,
    paddingHorizontal: 20,
    paddingVertical: 16,
    borderRadius: 26,
    borderWidth: 0,
    backgroundColor: colors.card,
    fontSize: 16,
    color: colors.text,
    lineHeight: 22,
    letterSpacing: -0.2,
    ...shadows.sm,
  },
  sendButton: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: colors.accent,
    justifyContent: 'center',
    alignItems: 'center',
    ...shadows.card,
  },
  sendButtonDisabled: {
    opacity: 0.35,
  },
  sendButtonText: {
    fontSize: 24,
    color: 'white',
    fontWeight: '600',
  },
  
  // Context bar - subtle secondary metadata below composer
  contextBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.screenPadding,
    paddingTop: 12,
    backgroundColor: 'transparent',
  },
  contextLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
  },
  contextRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  contextButton: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 16,
  },
  contextButtonDisabled: {
    opacity: 0.35,
  },
  contextButtonText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.textMuted,
    letterSpacing: -0.1,
  },
  contextButtonTextDisabled: {
    color: colors.textMuted,
    opacity: 0.5,
  },
  contextInfo: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  contextInfoText: {
    fontSize: 11,
    color: colors.textMuted,
    fontWeight: '500',
    letterSpacing: 0.1,
  },

  // Archived/Saved Chats View Styles - cleaner, more spacious.
  // Previously a separate `archivedStyles` StyleSheet.create() object,
  // merged into `styles` at runtime via `Object.assign(styles,
  // archivedStyles)` below this comment's original location. That merge
  // worked fine on-device (JS doesn't care), but TypeScript's static type
  // for `styles` only reflects the FIRST StyleSheet.create() call - it
  // has no way to know about a later runtime Object.assign - so every
  // `styles.archivedX`/`styles.deleteButton` reference in the JSX above
  // was a real (if harmless-at-runtime) type error. Combining both into
  // one StyleSheet.create() call removes the need for that runtime trick
  // entirely and makes every key properly typed.
  archivedView: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  archivedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.screenPadding,
    paddingVertical: 16,
    backgroundColor: 'transparent',
    borderBottomWidth: 0,
  },
  backButton: {
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  backButtonText: {
    fontSize: 17,
    color: colors.accent,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  archivedTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text,
    letterSpacing: -0.3,
  },
  archivedList: {
    flex: 1,
    paddingHorizontal: spacing.screenPadding,
    paddingTop: 16,
  },
  emptyArchived: {
    alignItems: 'center',
    paddingTop: 100,
  },
  emptyArchivedIcon: {
    fontSize: 56,
    marginBottom: 18,
  },
  emptyArchivedText: {
    fontSize: 20,
    fontWeight: '600',
    color: colors.text,
    marginBottom: 8,
    letterSpacing: -0.3,
  },
  emptyArchivedHint: {
    fontSize: 15,
    color: colors.textDim,
    lineHeight: 22,
  },
  archivedItem: {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderRadius: 16,
    marginBottom: 14,
    borderWidth: 0,
    overflow: 'hidden',
    ...shadows.card,
  },
  archivedItemMain: {
    flex: 1,
    padding: 18,
  },
  archivedItemTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
    marginBottom: 6,
    letterSpacing: -0.2,
  },
  archivedItemDate: {
    fontSize: 11,
    color: colors.textMuted,
    marginBottom: 8,
    fontWeight: '500',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  archivedItemPreview: {
    fontSize: 14,
    color: colors.textDim,
    lineHeight: 20,
  },
  deleteButton: {
    width: 52,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
  },
  deleteButtonText: {
    fontSize: 20,
    color: colors.danger,
    opacity: 0.6,
  },
});
