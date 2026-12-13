import React, { useState, useEffect, useRef } from 'react';
import { View, StyleSheet, Modal, ScrollView, TouchableOpacity, Alert, Keyboard, KeyboardAvoidingView, Platform } from 'react-native';
import { Text, Card, ActivityIndicator, Checkbox, Portal } from 'react-native-paper';
import { PaperTextInput as TextInput, PaperButton as Button } from './PaperText';
import DateTimePicker from '@react-native-community/datetimepicker';
import { voiceService, ExtractedEvent, SentenceSpan, EntryClassification } from '../services/voice-service';
import { eventService } from '../services/event-service';
import { databaseService } from '../services/database';
import { toLocalDateString } from '../utils/local-date';
import { EventType } from '../models/event';
import { FullEmojiPicker } from './FullEmojiPicker';
import { EventTypePicker } from './EventTypePicker';
import { getEventLabel } from '../constants/events';
import { extractObservationTag, extractSpokenObservationMarker } from '../utils/observation-tag';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import 'react-native-get-random-values';
import { v4 as uuidv4 } from 'uuid';

// Tag scoped to this one feature, so activating/deactivating here can
// never interact with keep-awake calls anywhere else in the app (per
// expo-keep-awake's own tag-scoping design - see
// https://docs.expo.dev/versions/v54.0.0/sdk/keep-awake/).
const RECORDING_KEEP_AWAKE_TAG = 'attune-voice-recording';

// Common short words that don't carry meaningful content on their own -
// stripped out before comparing a title against its description so
// overlap on "with"/"a"/"the" etc. doesn't count toward redundancy.
const TITLE_REDUNDANCY_STOPWORDS = new Set([
  'a', 'an', 'the', 'with', 'to', 'at', 'of', 'for', 'and', 'in', 'on',
  'his', 'her', 'their', 'he', 'she', 'they', 'it', 'was', 'were',
]);

function significantWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter((word) => word.length > 0 && !TITLE_REDUNDANCY_STOPWORDS.has(word));
}

/**
 * True when a divergent AI title is essentially just a restatement of
 * the description rather than a short, abstracted category label that
 * happens to share a word or two - e.g. title "Playdate with Vinny" +
 * description "Had a playdate with Vinny" (both render stacked on the
 * Today tab, so this reads as the same information twice).
 *
 * Two conditions, both required, to avoid rejecting legitimate
 * divergent titles that are genuinely shorter/more abstract than their
 * description (e.g. title "Built a Fort" + description "built an
 * elaborate fort out of couch cushions" - this SHOULD be kept, since
 * the description adds real new detail the title doesn't cover):
 * 1. Nearly every word in the title also appears in the description
 *    (overlapRatio) - a title inventing its own wording wouldn't trip
 *    this even if topically related.
 * 2. The title isn't meaningfully shorter than the description in
 *    content-word terms (titleToDescRatio) - this is what distinguishes
 *    a true restatement ("Played Nicely with Vinny" / "Played nicely
 *    with Vinny", nearly identical length) from a short category label
 *    that merely shares a keyword with a longer, more detailed
 *    description.
 */
function isTitleRedundantWithDescription(title: string, description: string): boolean {
  const titleWords = significantWords(title);
  const descWords = new Set(significantWords(description));
  if (titleWords.length === 0 || descWords.size === 0) return false;

  const overlapCount = titleWords.filter((word) => descWords.has(word)).length;
  const overlapRatio = overlapCount / titleWords.length;
  const titleToDescRatio = titleWords.length / descWords.size;

  return overlapRatio >= 0.8 && titleToDescRatio >= 0.6;
}

type VoiceLoggerState = 'idle' | 'recording' | 'transcribing' | 'review';

interface VoiceLoggerProps {
  childProfileId: string;
  onComplete: () => void;
  initialDate?: Date; // Optional: defaults to today if not provided
  onKeyboardVisibilityChange?: (visible: boolean) => void;
  onTextModeActivated?: () => void;
}

export function VoiceLogger({ childProfileId, onComplete, initialDate, onKeyboardVisibilityChange, onTextModeActivated }: VoiceLoggerProps) {
  const [state, setState] = useState<VoiceLoggerState>('idle');
  const [recordingDuration, setRecordingDuration] = useState(0);
  const [audioUri, setAudioUri] = useState<string | null>(null);
  const [transcript, setTranscript] = useState('');
  const [extractedEvents, setExtractedEvents] = useState<ExtractedEvent[]>([]);
  const [selectedEvents, setSelectedEvents] = useState<Set<number>>(new Set());
  const [includeDiary, setIncludeDiary] = useState(true); // Default to checked
  const [diaryEntry, setDiaryEntry] = useState('');
  const [useSummarizedDiary, setUseSummarizedDiary] = useState(false); // Default to Verbatim
  // Entry_Classification (see .kiro/specs/parent-observations/) - AI-
  // proposed on extraction, always a pre-set, one-tap-correctable
  // control rather than a required decision. Defaults to Diary-only so
  // behavior is unchanged if a backend response omits proposedClassification.
  const [isDiary, setIsDiary] = useState(true);
  const [isObservation, setIsObservation] = useState(false);
  // An entry currently classified as Observation-ONLY (not Both) is not
  // event-bearing by design - a trend/reflection isn't a dated thing
  // that happened today, so it has nothing for the Quick Log event
  // extraction to tag. Computed live from isDiary/isObservation (not
  // frozen at extraction time) so flipping the classification radio -
  // e.g. the Parent deciding a "[observation]"-tagged entry actually
  // belongs in "Both" - immediately brings any AI-extracted events back
  // into view/into the save, and vice versa, without a re-extraction
  // round-trip. See handleSave and the AI Analysis section's render
  // below, both of which gate on this instead of raw extractedEvents.
  const isPureObservation = isObservation && !isDiary;
  // What the Save button's label/disabled-state should reflect - 0 for
  // a pure Observation entry regardless of selectedEvents, since
  // handleSave won't persist any events in that case either (keeps the
  // button's promise honest rather than offering to "Save 3 Events"
  // when it will actually save 0).
  const effectiveSelectedEventCount = isPureObservation ? 0 : selectedEvents.size;
  // Sentence-level offsets (into transcript / diaryEntry respectively)
  // used at save time to compute highlightedRanges - see handleSave.
  const [transcriptSentences, setTranscriptSentences] = useState<SentenceSpan[]>([]);
  const [summarySentences, setSummarySentences] = useState<SentenceSpan[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState<Date>(initialDate || new Date());
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [tempDate, setTempDate] = useState<Date>(initialDate || new Date());
  const [valenceMenuVisible, setValenceMenuVisible] = useState<number | null>(null);
  const [showReviewModal, setShowReviewModal] = useState(false);
  const [transcriptExpanded, setTranscriptExpanded] = useState(false);
  const [emojiPickerVisible, setEmojiPickerVisible] = useState(false);
  const [editingEmojiIndex, setEditingEmojiIndex] = useState<number | null>(null);
  const [eventTypePickerVisible, setEventTypePickerVisible] = useState(false);
  const [editingEventTypeIndex, setEditingEventTypeIndex] = useState<number | null>(null);
  const [originalExtractedEvents, setOriginalExtractedEvents] = useState<ExtractedEvent[]>([]); // Track AI originals for corrections
  const [textInputMode, setTextInputMode] = useState(false);
  const [manualTranscript, setManualTranscript] = useState('');
  // Tracks how the transcript currently being reviewed/saved originated.
  // textInputMode gets reset to false right after submitting typed text
  // (so the UI returns to voice mode for next time), so we can't rely on
  // it alone to know the source at save time - this persists across that
  // reset for the lifetime of the current review.
  const [entrySource, setEntrySource] = useState<'voice' | 'text'>('voice');
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const textInputRef = useRef<any>(null);

  useEffect(() => {
    let interval: NodeJS.Timeout;
    if (state === 'recording') {
      interval = setInterval(async () => {
        const duration = await voiceService.getRecordingDuration();
        setRecordingDuration(duration);
      }, 100);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [state]);

  // Safety net: release the recording keep-awake lock if this component
  // ever unmounts while still mid-recording (e.g. the parent screen
  // force-unmounts this one for some unrelated reason) - every normal
  // exit path (stop, cancel, or the stop/start error paths) already
  // deactivates it explicitly; this only matters for the abnormal case
  // those paths don't cover.
  useEffect(() => {
    return () => {
      deactivateKeepAwake(RECORDING_KEEP_AWAKE_TAG);
    };
  }, []);

  // Listen for keyboard show/hide events
  useEffect(() => {
    const keyboardDidShowListener = Keyboard.addListener('keyboardDidShow', (event) => {
      setKeyboardVisible(true);
      setKeyboardHeight(event.endCoordinates.height);
      onKeyboardVisibilityChange?.(true);
    });
    const keyboardDidHideListener = Keyboard.addListener('keyboardDidHide', () => {
      setKeyboardVisible(false);
      setKeyboardHeight(0);
      onKeyboardVisibilityChange?.(false);
    });

    return () => {
      keyboardDidShowListener.remove();
      keyboardDidHideListener.remove();
    };
  }, [onKeyboardVisibilityChange]);

  // Update selectedDate when initialDate prop changes
  useEffect(() => {
    if (initialDate) {
      setSelectedDate(initialDate);
      setTempDate(initialDate);
    }
  }, [initialDate]);

  useEffect(() => {
    console.log('Valence menu visible changed to:', valenceMenuVisible);
  }, [valenceMenuVisible]);

  const handleStartRecording = async () => {
    try {
      setError(null);
      await voiceService.startRecording();
      setState('recording');
      setRecordingDuration(0);
      // Keep the screen awake for the duration of active recording - a
      // Parent dictating a log with the phone held up (or set down on a
      // table) has no reason to be touching the screen, so without this
      // the OS's normal auto-lock/dim timeout can kick in mid-recording.
      // Non-fatal if it fails (e.g. a device in a weird power state) -
      // never block the actual recording on this.
      activateKeepAwakeAsync(RECORDING_KEEP_AWAKE_TAG).catch((err) => {
        console.warn('Failed to activate keep-awake (non-fatal):', err);
      });
    } catch (error) {
      console.error('Failed to start recording:', error);
      setError('Failed to start recording');
      setState('idle');
    }
  };

  const handleStopRecording = async () => {
    try {
      console.log('🎙️ Stop recording initiated');
      console.log('📅 Selected date:', selectedDate.toISOString());
      console.log('👤 Child profile ID:', childProfileId);
      
      setEntrySource('voice');
      setState('transcribing');
      const uri = await voiceService.stopRecording();
      console.log('✅ Recording stopped, URI:', uri);
      setAudioUri(uri);
      // Active recording has ended - no need to keep the screen awake
      // through transcription/extraction, which the Parent isn't
      // actively interacting with anyway.
      deactivateKeepAwake(RECORDING_KEEP_AWAKE_TAG);

      console.log('🔄 Transcribing...');
      const transcriptionResult = await voiceService.transcribe(uri);

      // A leading spoken "Observation" marker (see
      // utils/observation-tag.ts's extractSpokenObservationMarker) is
      // stripped from the transcript BEFORE it's sent for extraction -
      // same "the backend never sees the marker" principle as the typed
      // "[observation]" tag. This is why transcribe() and extractEvents()
      // are called as two separate steps here instead of the bundled
      // voiceService.processRecording() convenience method - there's no
      // other point to intercept the transcript before extraction runs.
      const { text: strippedTranscript, isTagged } = extractSpokenObservationMarker(transcriptionResult.transcript);

      console.log('🔄 Extracting events...');
      const extraction = await voiceService.extractEvents(strippedTranscript, childProfileId);
      console.log('✅ Processing complete, events:', extraction.events.length);
      
      setTranscript(strippedTranscript);
      setExtractedEvents(extraction.events);
      setOriginalExtractedEvents(JSON.parse(JSON.stringify(extraction.events))); // Deep copy for comparison
      setDiaryEntry(extraction.diaryEntry || '');
      applyClassificationFromResult(extraction, isTagged);
      
      const allIndices = new Set(extraction.events.map((_, i) => i));
      setSelectedEvents(allIndices);
      
      setState('review');
      setShowReviewModal(true);
    } catch (error) {
      // Safety net: if voiceService.stopRecording() itself threw (before
      // reaching the deactivate call a few lines above), keep-awake would
      // otherwise stay active indefinitely with no active recording to
      // justify it. deactivateKeepAwake is idempotent - calling it again
      // for an already-inactive tag is a no-op, not an error.
      deactivateKeepAwake(RECORDING_KEEP_AWAKE_TAG);
      console.error('❌ Failed to process recording:', error);
      if (error instanceof Error) {
        console.error('❌ Error message:', error.message);
        console.error('❌ Error stack:', error.stack);
        
        // Show user-friendly error message
        let userMessage = error.message;
        
        // Check for specific error patterns
        if (error.message.includes('Cannot reach server') || error.message.includes('Network Error')) {
          userMessage = '⚠️ Cannot reach server\n\nPlease ensure:\n• Backend server is running\n• You have internet connection\n• API_BASE_URL is correctly configured';
        } else if (error.message.includes('Authentication failed')) {
          userMessage = '⚠️ Authentication expired\n\nPlease log out and log back in.';
        } else if (error.message.includes('timed out')) {
          userMessage = '⚠️ Processing took too long\n\nTry a shorter recording or check your connection.';
        } else if (error.message.includes('status code 500') || error.message.includes('Server error')) {
          userMessage = '⚠️ Server Error\n\nThe backend encountered an issue. Common causes:\n\n• OpenAI API key not configured\n• OpenAI API quota exceeded\n• Backend database connection failed\n• Invalid transcript format\n\nCheck backend server logs for details.';
        }
        
        setError(userMessage);
      } else {
        setError('Failed to process recording. Please try again.');
      }
      setState('idle');
      
      if (audioUri) {
        await voiceService.deleteRecording(audioUri);
      }
    }
  };

  const handleCancelRecording = async () => {
    await voiceService.cancelRecording();
    deactivateKeepAwake(RECORDING_KEEP_AWAKE_TAG);
    setState('idle');
    setRecordingDuration(0);
  };

  /**
   * Applies an extraction result's classification/sentence data to local
   * state - shared by every call site that receives an
   * EventExtractionResult (initial recording, re-extract, typed text),
   * so the AI-proposed classification is populated consistently
   * everywhere rather than duplicated three times.
   *
   * `forceObservation` is set when the Parent typed a leading
   * "[observation]"/"[obs]" tag (see utils/observation-tag.ts) - it
   * pre-selects Observation-only regardless of what the AI proposed,
   * same as every other classification signal: still just a one-tap-
   * correctable default on the review screen's radio control, never a
   * hard lock.
   */
  const applyClassificationFromResult = (
    result: { proposedClassification?: EntryClassification; transcriptSentences?: SentenceSpan[]; summarySentences?: SentenceSpan[] },
    forceObservation = false
  ) => {
    setIsDiary(forceObservation ? false : (result.proposedClassification?.isDiary ?? true));
    setIsObservation(forceObservation ? true : (result.proposedClassification?.isObservation ?? false));
    setTranscriptSentences(result.transcriptSentences ?? []);
    setSummarySentences(result.summarySentences ?? []);
  };

  const handleToggleEvent = (index: number) => {
    const newSelected = new Set(selectedEvents);
    if (newSelected.has(index)) {
      newSelected.delete(index);
    } else {
      newSelected.add(index);
    }
    setSelectedEvents(newSelected);
  };

  const handleUpdateEvent = (index: number, updates: Partial<ExtractedEvent>) => {
    const newEvents = [...extractedEvents];
    newEvents[index] = { ...newEvents[index], ...updates };
    setExtractedEvents(newEvents);
  };

  const handleOpenEmojiPicker = (index: number) => {
    console.log('Opening emoji picker for event', index);
    setEditingEmojiIndex(index);
    setShowReviewModal(false);
    // Small delay to let review modal close before emoji picker opens
    requestAnimationFrame(() => {
      setEmojiPickerVisible(true);
    });
  };

  const handleEmojiSelect = (emoji: string) => {
    console.log('Emoji selected:', emoji);
    if (editingEmojiIndex !== null) {
      handleUpdateEvent(editingEmojiIndex, { emoji });
    }
    setEmojiPickerVisible(false);
    setEditingEmojiIndex(null);
    // Small delay to let emoji picker close before review modal opens
    requestAnimationFrame(() => {
      setShowReviewModal(true);
    });
  };

  const handleOpenEventTypePicker = (index: number) => {
    console.log('Opening event type picker for event', index);
    setEditingEventTypeIndex(index);
    setShowReviewModal(false);
    requestAnimationFrame(() => {
      setEventTypePickerVisible(true);
    });
  };

  const handleEventTypeSelect = (eventType: EventType, label: string, emoji: string) => {
    console.log('Event type selected:', eventType, label, emoji);
    if (editingEventTypeIndex !== null) {
      // Build updates object
      const updates: Partial<ExtractedEvent> = {
        eventType,
      };
      
      // Only update emoji if one was provided (not empty string)
      if (emoji) {
        updates.emoji = emoji;
      }
      
      // For custom events, store the custom label separately. For
      // standard types, reset title to the canonical label (`label` here
      // is EventTypePicker's getEventLabel() output) so a user manually
      // re-picking the type doesn't keep showing a stale AI-generated
      // title that belonged to the OLD type.
      if (eventType === 'custom') {
        (updates as any).customLabel = label;
      } else {
        updates.title = label;
      }
      
      handleUpdateEvent(editingEventTypeIndex, updates);
    }
    setEventTypePickerVisible(false);
    setEditingEventTypeIndex(null);
    requestAnimationFrame(() => {
      setShowReviewModal(true);
    });
  };

  const handleReExtract = async () => {
    try {
      setState('transcribing');
      setShowReviewModal(false);
      
      const result = await voiceService.extractEvents(transcript, childProfileId);
      setExtractedEvents(result.events);
      setOriginalExtractedEvents(JSON.parse(JSON.stringify(result.events))); // Deep copy
      setDiaryEntry(result.diaryEntry || '');
      applyClassificationFromResult(result);
      
      const allIndices = new Set(result.events.map((_, i) => i));
      setSelectedEvents(allIndices);
      
      setState('review');
      setShowReviewModal(true);
    } catch (error) {
      console.error('Failed to re-extract events:', error);
      setError('Failed to re-extract events');
      setState('review');
      setShowReviewModal(true);
    }
  };

  const handleSave = async () => {
    try {
      setShowReviewModal(false);
      setState('transcribing');
      
      // Use current time for today, noon for past dates
      const isToday = selectedDate.toDateString() === new Date().toDateString();
      const logDate = new Date(selectedDate);
      if (isToday) {
        // Use current time for today's events
        logDate.setTime(Date.now());
      } else {
        // Use noon for past dates
        logDate.setHours(12, 0, 0, 0);
      }

      if (includeDiary && diaryEntry.trim()) {
        // Use verbatim transcript or summarized diary entry based on checkbox
        const diaryContent = useSummarizedDiary ? diaryEntry : transcript;

        // Pick the span list matching whichever content mode is actually
        // being saved - transcriptSentences offsets are only valid
        // against `transcript`, summarySentences offsets only valid
        // against `diaryEntry`. Since diaryContent is exactly one of
        // those two strings, this is always the correct, valid array.
        const relevantSpans = useSummarizedDiary ? summarySentences : transcriptSentences;
        const highlightedRanges = relevantSpans
          .filter((s) => s.isObservational)
          .map(({ start, end }) => ({ start, end }));

        await databaseService.createDiaryEntry({
          id: uuidv4(),
          childProfileId,
          content: diaryContent,
          date: logDate,
          timestamp: logDate,
          // DiaryEntry only supports 'voice' | 'manual' - typed text logs
          // are closer to 'manual' entry than a voice recording.
          source: entrySource === 'text' ? 'manual' : 'voice',
          createdAt: new Date(),
          // Freeze the calendar day the user intended (logDate is already
          // "today" or "noon on the picked past day") using this device's
          // local timezone right now - see .kiro/specs/timezone-safe-dates/.
          localDate: toLocalDateString(logDate),
          // AI-proposed classification, possibly corrected by the Parent
          // via the review-step control (see classificationOptions below).
          isDiary,
          isObservation,
          highlightedRanges: highlightedRanges.length > 0 ? highlightedRanges : undefined,
          // Records which content mode was actually saved, so Observation
          // excerpts never present an AI paraphrase as a direct quote
          // (see observation-service.ts's getObservationExcerpt).
          isSummarized: useSummarizedDiary,
        });
      }

      // A pure Observation entry never saves events, regardless of
      // which ones happen to be checked - see isPureObservation's
      // comment above. This only affects what gets PERSISTED; it
      // intentionally doesn't clear `selectedEvents` itself, so the
      // Parent's checkbox picks are preserved if they flip the
      // classification back to Diary/Both before saving.
      const selectedEventsList = isPureObservation
        ? []
        : extractedEvents.filter((_, i) => selectedEvents.has(i));
      
      // Track corrections for ML training
      for (let i = 0; i < selectedEventsList.length; i++) {
        const currentEvent = selectedEventsList[i];
        const originalEvent = originalExtractedEvents[i];
        
        // Check if user made corrections
        if (originalEvent) {
          const eventTypeChanged = currentEvent.eventType !== originalEvent.eventType;
          const emojiChanged = currentEvent.emoji !== originalEvent.emoji;
          const valenceChanged = currentEvent.valence !== originalEvent.valence;
          
          if (eventTypeChanged || emojiChanged || valenceChanged) {
            // Determine correction type
            let correctionType: 'event_type' | 'emoji' | 'valence' | 'multiple';
            const changedCount = [eventTypeChanged, emojiChanged, valenceChanged].filter(Boolean).length;
            if (changedCount > 1) {
              correctionType = 'multiple';
            } else if (eventTypeChanged) {
              correctionType = 'event_type';
            } else if (emojiChanged) {
              correctionType = 'emoji';
            } else {
              correctionType = 'valence';
            }

            // Store correction for ML training
            await databaseService.createVoiceLogCorrection({
              id: uuidv4(),
              childProfileId,
              transcriptSnippet: currentEvent.description,
              fullTranscript: transcript,
              aiOriginal: {
                eventType: originalEvent.eventType,
                emoji: originalEvent.emoji || '',
                valence: originalEvent.valence || 'neutral',
                description: originalEvent.description,
              },
              userCorrected: {
                eventType: currentEvent.eventType,
                emoji: currentEvent.emoji || '',
                valence: currentEvent.valence || 'neutral',
                description: currentEvent.description,
              },
              correctionType,
              createdAt: new Date(),
            });

            console.log(`📊 Correction logged: ${originalEvent.eventType} → ${currentEvent.eventType}`);
          }
        }

        // Only persist a customLabel when the display title actually
        // diverges from the canonical label for this eventType - e.g.
        // "Played Lego" for eventType "creative" (canonical: "Creative").
        // This reuses the existing customLabel column/display pattern
        // (event-form.tsx, EventsView.tsx, relationship-detail.tsx all
        // already do `customLabel || getEventLabel(eventType)`) instead
        // of introducing a new column, and keeps the DB clean for the
        // common case where the AI's title just matches the canonical one.
        const explicitCustomLabel = (currentEvent as any).customLabel;
        const aiTitleDivergesFromCanonical =
          currentEvent.title && currentEvent.title !== getEventLabel(currentEvent.eventType);
        // The extraction prompt already instructs the model not to let
        // the title restate the description (e.g. title "Playdate with
        // Vinny" + description "Had a playdate with Vinny" - reported
        // as redundant on the Today tab, where both render stacked on
        // top of each other), but that's prose guidance with no
        // mechanical enforcement, so the model still does it often
        // enough to be a real pattern. This is the backstop: if the
        // divergent title is almost entirely just a subset of the
        // description's own words (not a short, abstracted CATEGORY
        // label that happens to share a couple of keywords, like the
        // prompt's own "Built a Fort" / "built an elaborate fort out of
        // couch cushions" example, which should still be kept), fall
        // back to the canonical label instead of showing the same
        // information twice.
        const aiTitleIsRedundantWithDescription =
          !!aiTitleDivergesFromCanonical &&
          isTitleRedundantWithDescription(currentEvent.title!, currentEvent.description || '');
        const customLabel =
          explicitCustomLabel ||
          (aiTitleDivergesFromCanonical && !aiTitleIsRedundantWithDescription ? currentEvent.title : undefined);

        // Create the event
        await eventService.createEvent({
          childProfileId,
          eventType: currentEvent.eventType,
          timestamp: logDate,
          notes: currentEvent.description,
          source: entrySource,
          transcript,
          valence: currentEvent.valence,
          customEmoji: currentEvent.emoji, // Pass custom emoji through
          ...(customLabel && { customLabel }),
        });
      }

      if (audioUri) {
        await voiceService.deleteRecording(audioUri);
      }

      // Reset state to defaults
      setState('idle');
      setTranscript('');
      setExtractedEvents([]);
      setOriginalExtractedEvents([]);
      setSelectedEvents(new Set());
      setDiaryEntry('');
      setAudioUri(null);
      setTranscriptExpanded(false);
      setIncludeDiary(true); // Reset to default (checked)
      setUseSummarizedDiary(false); // Reset to default (Verbatim)
      setEntrySource('voice'); // Reset to default for next session
      setIsDiary(true);
      setIsObservation(false);
      setTranscriptSentences([]);
      setSummarySentences([]);
      
      onComplete();
    } catch (error) {
      console.error('Failed to save events:', error);
      setError('Failed to save events');
      setState('idle');
    }
  };

  const handleCancel = async () => {
    if (audioUri) {
      await voiceService.deleteRecording(audioUri);
    }
    setShowReviewModal(false);
    setState('idle');
    setTranscript('');
    setExtractedEvents([]);
    setOriginalExtractedEvents([]);
    setSelectedEvents(new Set());
    setDiaryEntry('');
    setAudioUri(null);
    setIsDiary(true);
    setIsObservation(false);
    setTranscriptSentences([]);
    setSummarySentences([]);
  };

  const handleSubmitTypedText = async () => {
    if (!manualTranscript.trim()) {
      setError('Please enter some text');
      return;
    }

    try {
      setEntrySource('text');
      setState('transcribing');
      setError(null);

      // A leading "[observation]"/"[obs]" tag is stripped BEFORE the text
      // ever reaches the backend/LLM - see utils/observation-tag.ts. The
      // backend never sees the tag, so it can't leak into an AI summary
      // or affect sentence-splitting/classification there; it only
      // pre-selects Observation on this review screen below.
      const { text: strippedTranscript, isTagged } = extractObservationTag(manualTranscript);

      const result = await voiceService.extractEvents(strippedTranscript, childProfileId);
      
      setTranscript(strippedTranscript);
      setExtractedEvents(result.events);
      setOriginalExtractedEvents(JSON.parse(JSON.stringify(result.events)));
      setDiaryEntry(result.diaryEntry || '');
      applyClassificationFromResult(result, isTagged);
      
      const allIndices = new Set(result.events.map((_, i) => i));
      setSelectedEvents(allIndices);
      
      setState('review');
      setShowReviewModal(true);
      setTextInputMode(false); // Reset to voice mode after submission
      setManualTranscript(''); // Clear the input
    } catch (error) {
      console.error('Failed to extract events from text:', error);
      setError('Failed to extract events. Please try again.');
      setState('idle');
    }
  };

  const getValenceIcon = (valence?: 'positive' | 'negative' | 'neutral') => {
    if (valence === 'positive') return '✅';
    if (valence === 'negative') return '⚠️';
    return '➖';
  };

  const getValenceLabel = (valence?: 'positive' | 'negative' | 'neutral') => {
    if (valence === 'positive') return 'Positive';
    if (valence === 'negative') return 'Negative';
    return 'Neutral';
  };

  const formatDuration = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  // The main button that changes color based on state
  const renderButton = () => {
    // Show error state if there's an error
    if (error && state === 'idle') {
      return (
        <View style={styles.errorContainer}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            onPress={() => {
              setError(null);
              if (textInputMode) {
                handleSubmitTypedText();
              } else {
                handleStartRecording();
              }
            }}
            activeOpacity={0.8}
            style={styles.voiceButtonBlue}
          >
            <Text style={styles.voiceButtonText}>
              {textInputMode ? '📝 Try Again' : '🎙️ Try Again'}
            </Text>
          </TouchableOpacity>
        </View>
      );
    }

    if (state === 'idle') {
      // Text input mode
      if (textInputMode) {
        return (
          <KeyboardAvoidingView 
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            style={styles.keyboardAvoidingView}
          >
            <View ref={textInputRef} style={styles.textInputContainer}>
              {/* Dismiss keyboard button - only show when keyboard is visible */}
              {keyboardVisible && (
                <TouchableOpacity
                  onPress={() => Keyboard.dismiss()}
                  style={styles.dismissKeyboardButton}
                  activeOpacity={0.7}
                >
                  <Text style={styles.dismissKeyboardText}>⌨️ Hide Keyboard</Text>
                </TouchableOpacity>
              )}
              <TextInput
                value={manualTranscript}
                onChangeText={setManualTranscript}
                multiline
                scrollEnabled={true}
                numberOfLines={8}
                placeholder="Type or paste what happened today..."
                style={styles.manualInput}
                mode="outlined"
                outlineColor="#4A90E2"
                activeOutlineColor="#4A90E2"
                placeholderTextColor="#B2BEC3"
                textAlignVertical="top"
              />
              {/* Hint for the manual "[observation]" tag (see
                  utils/observation-tag.ts) - placed directly under the
                  input it applies to, so it doesn't read as an "off-menu
                  trick" discoverable only by accident. */}
              <Text style={styles.observationTagHint}>
                Tip: start with [observation] to tag this as an observation
              </Text>
              <TouchableOpacity
                onPress={handleSubmitTypedText}
                activeOpacity={0.8}
                style={[styles.voiceButtonBlue, !manualTranscript.trim() && styles.buttonDisabled]}
                disabled={!manualTranscript.trim()}
              >
                <Text style={styles.voiceButtonText}>⌨️ Extract Events from Text</Text>
              </TouchableOpacity>
            </View>
          </KeyboardAvoidingView>
        );
      }

      // Voice recording mode (default)
      return (
        <View>
          <TouchableOpacity
            onPress={handleStartRecording}
            activeOpacity={0.8}
            style={styles.voiceButtonBlue}
          >
            <Text style={styles.voiceButtonText}>🎙️ Start Voice Log</Text>
          </TouchableOpacity>
          {/* Hint for the spoken "Observation" marker (see
              utils/observation-tag.ts's extractSpokenObservationMarker) -
              same rationale as the typed [observation] tag's hint below
              the text input: placed right under the control it applies
              to, so it reads as a documented feature, not an
              accidentally-discovered trick. */}
          <Text style={styles.observationTagHint}>
            Tip: say "Observation" first to tag this as an observation
          </Text>
        </View>
      );
    }

    if (state === 'recording') {
      return (
        <TouchableOpacity
          onPress={handleStopRecording}
          activeOpacity={0.8}
          style={styles.voiceButtonRed}
        >
          <Text style={styles.voiceButtonText}>
            🔴 Recording... {formatDuration(recordingDuration)} (tap to stop)
          </Text>
        </TouchableOpacity>
      );
    }

    if (state === 'transcribing') {
      return (
        <View style={styles.voiceButtonYellow}>
          <ActivityIndicator size="small" color="#FFF" style={{ marginRight: 8 }} />
          <Text style={styles.voiceButtonText}>⏳ Transcribing...</Text>
        </View>
      );
    }

    // Review state - button goes back to idle appearance
    return (
      <TouchableOpacity
        onPress={handleStartRecording}
        activeOpacity={0.8}
        style={styles.voiceButtonBlue}
      >
        <Text style={styles.voiceButtonText}>🎙️ Start Voice Log</Text>
      </TouchableOpacity>
    );
  };

  return (
    <>
      {/* Main action button/input based on mode */}
      {renderButton()}

      {/* Single toggle button to switch modes */}
      <TouchableOpacity
        onPress={() => {
          const newMode = !textInputMode;
          setTextInputMode(newMode);
          setManualTranscript('');
          setError(null);
          // Notify parent when switching TO text mode
          if (newMode) {
            onTextModeActivated?.();
          }
        }}
        style={styles.switchModeButton}
        activeOpacity={0.7}
      >
        <Text style={styles.switchModeText}>
          {textInputMode ? '🎙️ Switch to Voice' : '⌨️ Switch to Text Log'}
        </Text>
      </TouchableOpacity>

      {/* Full Emoji Picker - Slides up as full screen */}
      <FullEmojiPicker
        visible={emojiPickerVisible}
        onSelect={handleEmojiSelect}
        onClose={() => {
          setEmojiPickerVisible(false);
          setEditingEmojiIndex(null);
          requestAnimationFrame(() => {
            setShowReviewModal(true);
          });
        }}
      />

      {/* Event Type Picker - Slides up as bottom sheet */}
      <EventTypePicker
        visible={eventTypePickerVisible}
        currentEventType={editingEventTypeIndex !== null ? extractedEvents[editingEventTypeIndex]?.eventType : 'custom'}
        onSelect={handleEventTypeSelect}
        onClose={() => {
          setEventTypePickerVisible(false);
          setEditingEventTypeIndex(null);
          requestAnimationFrame(() => {
            setShowReviewModal(true);
          });
        }}
      />

      {/* Review Modal - Refined AI workflow experience */}
      <Portal>
        <Modal
          visible={showReviewModal}
          animationType="none"
          transparent={true}
          onRequestClose={handleCancel}
        >
          <View style={styles.modalOverlay}>
            <View style={styles.modalContent}>
              <ScrollView style={styles.modalScroll}>
                {/* Compressed header with inline date */}
                <View style={styles.headerSection}>
                  <Text style={styles.modalTitle}>
                    {entrySource === 'text' ? 'Review Text Log' : 'Review Voice Log'}
                  </Text>
                  <TouchableOpacity
                    onPress={() => {
                      setTempDate(selectedDate);
                      setShowDatePicker(true);
                    }}
                    style={styles.dateButton}
                  >
                    <Text style={styles.dateButtonText}>
                      {selectedDate.toLocaleDateString('en-US', { 
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric'
                      })}
                    </Text>
                  </TouchableOpacity>

                  {showDatePicker && (
                    <View style={styles.datePickerContainer}>
                      <DateTimePicker
                        value={tempDate}
                        mode="date"
                        display="spinner"
                        onChange={(event, date) => {
                          if (date) {
                            setTempDate(date);
                          }
                        }}
                        maximumDate={new Date()}
                      />
                      <View style={styles.datePickerButtons}>
                        <Button
                          mode="outlined"
                          onPress={() => {
                            setShowDatePicker(false);
                            setTempDate(selectedDate);
                          }}
                          style={styles.datePickerCancelButton}
                          color="#666"
                          compact
                        >
                          Cancel
                        </Button>
                        <Button
                          mode="contained"
                          onPress={() => {
                            setSelectedDate(tempDate);
                            setShowDatePicker(false);
                          }}
                          style={styles.datePickerConfirmButton}
                          color="#4A90E2"
                          compact
                        >
                          Confirm
                        </Button>
                      </View>
                    </View>
                  )}
                </View>

                {/* Unified transcript section */}
                <View style={styles.transcriptSection}>
                  <Text style={styles.sectionLabel}>What you said</Text>
                  <View style={styles.transcriptEditor}>
                    <TextInput
                      value={transcript}
                      onChangeText={setTranscript}
                      multiline
                      numberOfLines={transcriptExpanded ? undefined : 4}
                      style={[
                        styles.transcriptInput,
                        transcriptExpanded && styles.transcriptInputExpanded,
                        { color: '#2D3436' }, // v4's TextInput has no `color` prop (v5-only) - text color is set via style instead
                      ]}
                      mode="flat"
                      underlineColor="transparent"
                      activeUnderlineColor="transparent"
                      onFocus={() => setTranscriptExpanded(true)}
                      onBlur={() => setTranscriptExpanded(false)}
                      placeholder="Edit transcript if needed..."
                      placeholderTextColor="#B2BEC3"
                      scrollEnabled={transcriptExpanded} // Allow scrolling only when expanded if content is very long
                    />
                    {/* Integrated controls */}
                    <View style={styles.transcriptControls}>
                      <TouchableOpacity 
                        onPress={() => setTranscriptExpanded(!transcriptExpanded)}
                        style={styles.transcriptControlButton}
                      >
                        <Text style={styles.transcriptControlText}>
                          {transcriptExpanded ? 'Show less' : 'Show more'}
                        </Text>
                      </TouchableOpacity>
                      <Text style={styles.controlDivider}>·</Text>
                      <TouchableOpacity 
                        onPress={handleReExtract}
                        style={styles.transcriptControlButton}
                      >
                        <Text style={styles.transcriptControlText}>Re-analyze</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                </View>

                {/* AI Analysis - emphasized as primary value. Hidden
                    entirely for a pure Observation entry (see
                    isPureObservation above) - events aren't this view's
                    concern there, so there's nothing to review/adjust,
                    and nothing proposed here would be saved anyway. */}
                {!isPureObservation && (
                <View style={styles.aiAnalysisSection}>
                  <View style={styles.aiAnalysisHeader}>
                    <Text style={styles.aiAnalysisTitle}>
                      ✨ AI extracted {extractedEvents.length} event{extractedEvents.length === 1 ? '' : 's'}
                    </Text>
                    {extractedEvents.length > 0 && (
                      <Text style={styles.aiAnalysisSubtitle}>
                        Review and adjust before saving
                      </Text>
                    )}
                  </View>

                {extractedEvents.map((event, index) => (
                  <Card key={index} style={styles.eventCard}>
                    <Card.Content style={styles.eventCardContent}>
                      <View style={styles.eventTopRow}>
                        <Checkbox.Android
                          status={selectedEvents.has(index) ? 'checked' : 'unchecked'}
                          onPress={() => handleToggleEvent(index)}
                          color="#4A90E2"
                        />
                        <TouchableOpacity 
                          onPress={() => handleOpenEmojiPicker(index)}
                          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                        >
                          <Text style={styles.eventEmoji}>
                            {event.emoji || '📝'}
                          </Text>
                        </TouchableOpacity>
                        <View style={styles.eventInfo}>
                          <TouchableOpacity onPress={() => handleOpenEventTypePicker(index)}>
                            <Text style={styles.eventType}>
                              {/* Priority: user's custom type-picker label (eventType === 'custom')
                                  > AI-generated title (defaults to the canonical label, but can be
                                  more specific - e.g. "Played Lego" instead of "Played Outside",
                                  see TITLE SELECTION rules in openai-service.ts)
                                  > canonical label derived from eventType as a last-resort fallback
                                  for events from before the title field existed. */}
                              {(event as any).customLabel || event.title || getEventLabel(event.eventType)}
                            </Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                      
                      <Text style={styles.eventDescription}>
                        {event.description}
                      </Text>

                      <View style={styles.impactRow}>
                        <Text style={styles.impactLabel}>Impact:</Text>
                        <TouchableOpacity
                          style={styles.impactBadge}
                          onPress={() => {
                            Alert.alert(
                              'Select Impact',
                              'Choose the emotional impact of this event',
                              [
                                {
                                  text: '✅ Positive',
                                  onPress: () => handleUpdateEvent(index, { valence: 'positive' })
                                },
                                {
                                  text: '➖ Neutral',
                                  onPress: () => handleUpdateEvent(index, { valence: 'neutral' })
                                },
                                {
                                  text: '⚠️ Negative',
                                  onPress: () => handleUpdateEvent(index, { valence: 'negative' })
                                },
                                {
                                  text: 'Cancel',
                                  style: 'cancel'
                                }
                              ],
                              { cancelable: true }
                            );
                          }}
                        >
                          <Text style={styles.impactText}>
                            {getValenceIcon(event.valence)} {getValenceLabel(event.valence)} ▼
                          </Text>
                        </TouchableOpacity>
                      </View>
                    </Card.Content>
                  </Card>
                ))}
                </View>
                )}

                {/* Simplified save options - no section header */}
                <View style={styles.saveOptionsSection}>
                  <TouchableOpacity 
                    onPress={() => setIncludeDiary(!includeDiary)}
                    style={styles.diaryOption}
                  >
                    <Checkbox.Android
                      status={includeDiary ? 'checked' : 'unchecked'}
                      onPress={() => setIncludeDiary(!includeDiary)}
                      color="#4A90E2"
                    />
                    <View style={styles.diaryOptionContent}>
                      <Text style={styles.diaryOptionLabel}>
                        📔 Save as diary entry
                      </Text>
                      {includeDiary && (
                        <Text style={styles.diaryOptionHint}>
                          {useSummarizedDiary ? 'AI summary' : 'Verbatim transcript'}
                        </Text>
                      )}
                    </View>
                  </TouchableOpacity>

                  {includeDiary && (
                    <View style={styles.diaryFormatOptions}>
                      <TouchableOpacity 
                        onPress={() => setUseSummarizedDiary(true)}
                        style={styles.radioOption}
                      >
                        <View style={[
                          styles.radioCircle,
                          useSummarizedDiary && styles.radioCircleSelected
                        ]}>
                          {useSummarizedDiary && <View style={styles.radioDot} />}
                        </View>
                        <Text style={styles.radioLabel}>AI Summary</Text>
                      </TouchableOpacity>
                      <TouchableOpacity 
                        onPress={() => setUseSummarizedDiary(false)}
                        style={styles.radioOption}
                      >
                        <View style={[
                          styles.radioCircle,
                          !useSummarizedDiary && styles.radioCircleSelected
                        ]}>
                          {!useSummarizedDiary && <View style={styles.radioDot} />}
                        </View>
                        <Text style={styles.radioLabel}>Verbatim</Text>
                      </TouchableOpacity>
                    </View>
                  )}

                  {/* AI Summary preview/editor - this is the actual text
                      that gets saved as the diary entry when "AI Summary"
                      is selected above (see handleSave's
                      `useSummarizedDiary ? diaryEntry : transcript`).
                      Previously there was no way to see or edit this
                      before saving - a Parent had to save, go to the
                      Today tab, and edit the entry there to fix anything
                      wrong with the AI's wording. Mirrors the transcript
                      editor above (same editable-box treatment), styled
                      italic to visually read as "AI-generated, edit if
                      needed" rather than the Parent's own verbatim words. */}
                  {includeDiary && useSummarizedDiary && (
                    <View style={styles.diarySummarySection}>
                      <Text style={styles.sectionLabel}>AI Summary (edit if needed)</Text>
                      <View style={styles.transcriptEditor}>
                        <TextInput
                          value={diaryEntry}
                          onChangeText={setDiaryEntry}
                          multiline
                          numberOfLines={4}
                          style={[styles.transcriptInput, styles.diarySummaryInput]}
                          mode="flat"
                          underlineColor="transparent"
                          activeUnderlineColor="transparent"
                          placeholder="AI summary will appear here..."
                          placeholderTextColor="#B2BEC3"
                        />
                      </View>
                    </View>
                  )}

                  {/* Entry_Classification - AI-proposed on extraction (see
                      applyClassificationFromResult), pre-selected here so no
                      Parent interaction is required; one tap to override.
                      See .kiro/specs/parent-observations/. Own style (not
                      diaryFormatOptions) since 3 longer labels at the same
                      46px margin/20px gap overflowed the modal width -
                      wraps to a second row on narrow screens instead. */}
                  {includeDiary && (
                    <View style={styles.classificationOptions}>
                      <TouchableOpacity
                        onPress={() => { setIsDiary(true); setIsObservation(false); }}
                        style={styles.radioOption}
                      >
                        <View style={[
                          styles.radioCircle,
                          (isDiary && !isObservation) && styles.radioCircleSelected
                        ]}>
                          {(isDiary && !isObservation) && <View style={styles.radioDot} />}
                        </View>
                        <Text style={styles.radioLabel}>📔 Diary</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => { setIsDiary(false); setIsObservation(true); }}
                        style={styles.radioOption}
                      >
                        <View style={[
                          styles.radioCircle,
                          (!isDiary && isObservation) && styles.radioCircleSelected
                        ]}>
                          {(!isDiary && isObservation) && <View style={styles.radioDot} />}
                        </View>
                        <Text style={styles.radioLabel}>🌱 Observation</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => { setIsDiary(true); setIsObservation(true); }}
                        style={styles.radioOption}
                      >
                        <View style={[
                          styles.radioCircle,
                          (isDiary && isObservation) && styles.radioCircleSelected
                        ]}>
                          {(isDiary && isObservation) && <View style={styles.radioDot} />}
                        </View>
                        <Text style={styles.radioLabel}>➕ Both</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                </View>

                {error && (
                  <Text style={styles.error}>{error}</Text>
                )}

                {/* Action Buttons */}
                <View style={styles.actionButtons}>
                  <Button
                    mode="outlined"
                    onPress={handleCancel}
                    style={styles.cancelButton}
                    color="#666"
                  >
                    Cancel
                  </Button>
                  <Button
                    mode="contained"
                    onPress={handleSave}
                    style={styles.saveButton}
                    color="#4A90E2"
                    disabled={effectiveSelectedEventCount === 0 && !includeDiary}
                  >
                    {effectiveSelectedEventCount > 0 
                      ? `Save ${effectiveSelectedEventCount} Event${effectiveSelectedEventCount === 1 ? '' : 's'}`
                      : 'Save Diary'
                    }
                  </Button>
                </View>
              </ScrollView>
            </View>
          </View>
        </Modal>
      </Portal>
    </>
  );
}

const styles = StyleSheet.create({
  // Error container for voice log errors
  errorContainer: {
    marginBottom: 16,
  },
  errorText: {
    color: '#E74C3C',
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 12,
    padding: 12,
    backgroundColor: 'rgba(231, 76, 60, 0.08)',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(231, 76, 60, 0.2)',
    textAlign: 'center',
  },
  // Button states - ENHANCED for primary CTA prominence
  voiceButtonBlue: {
    backgroundColor: '#4A90E2',
    paddingVertical: 18, // Increased from 16
    paddingHorizontal: 24,
    borderRadius: 14, // Slightly larger
    marginBottom: 16, // Increased from 12
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#4A90E2', // Blue shadow for prominence
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25, // Stronger shadow
    shadowRadius: 8,
    elevation: 6,
    minHeight: 58, // Increased from implicit
  },
  voiceButtonRed: {
    backgroundColor: '#E74C3C',
    paddingVertical: 18, // Increased from 16
    paddingHorizontal: 24,
    borderRadius: 14,
    marginBottom: 16, // Increased from 12
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#E74C3C',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    elevation: 6,
    minHeight: 58,
  },
  voiceButtonYellow: {
    backgroundColor: '#F39C12',
    paddingVertical: 18, // Increased from 16
    paddingHorizontal: 24,
    borderRadius: 14,
    marginBottom: 16, // Increased from 12
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    shadowColor: '#F39C12',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    elevation: 6,
    minHeight: 58,
  },
  voiceButtonText: {
    color: '#FFFFFF',
    fontSize: 17, // Increased from 16
    fontWeight: '700', // Bolder
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  keyboardAvoidingView: {
    // Remove flex to prevent over-expansion
  },
  switchModeButton: {
    alignItems: 'center',
    paddingVertical: 10,
    marginTop: -4, // Negative margin to pull it closer to button above
    marginBottom: 0, // Remove bottom margin to move it up
  },
  switchModeText: {
    color: '#4A90E2',
    fontSize: 14,
    fontWeight: '600',
  },
  textInputContainer: {
    marginBottom: 0,
  },
  manualInput: {
    marginBottom: 12,
    backgroundColor: '#fff',
    fontSize: 15,
    lineHeight: 22,
    minHeight: 180, // Increased from 140 for more visible typing area
    maxHeight: 240, // Cap the height
  },
  // Sits directly under manualInput, above the submit button - see
  // utils/observation-tag.ts for what the tag does.
  observationTagHint: {
    fontSize: 12,
    color: '#7A8C99',
    marginTop: -6,
    marginBottom: 10,
  },
  dismissKeyboardButton: {
    alignItems: 'center',
    paddingVertical: 8,
    marginBottom: 8, // Space before text input
  },
  dismissKeyboardText: {
    color: '#7A8C99',
    fontSize: 13,
    fontWeight: '500',
  },
  // Modal overlay
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  modalContent: {
    backgroundColor: '#FFF',
    borderRadius: 16,
    width: '100%',
    maxHeight: '80%',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 8,
  },
  modalScroll: {
    padding: 20,
  },
  // Compressed header with inline date
  headerSection: {
    marginBottom: 18,
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: '600',
    marginBottom: 6,
    textAlign: 'center',
    color: '#2D3436',
    letterSpacing: -0.3,
  },
  dateButton: {
    alignSelf: 'center',
    paddingVertical: 4,
    paddingHorizontal: 12,
  },
  dateButtonText: {
    fontSize: 13,
    color: '#636E72',
    fontWeight: '500',
  },
  datePickerContainer: {
    backgroundColor: '#FAFBFC',
    borderRadius: 12,
    padding: 16,
    marginTop: 12,
    borderWidth: 1,
    borderColor: 'rgba(45,52,54,0.08)',
  },
  datePickerButtons: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 12,
  },
  datePickerCancelButton: {
    flex: 1,
    borderColor: 'rgba(45,52,54,0.12)',
  },
  datePickerConfirmButton: {
    flex: 1,
  },
  // Unified transcript section
  transcriptSection: {
    marginBottom: 18,
  },
  sectionLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: '#636E72',
    letterSpacing: -0.1,
    marginBottom: 8,
  },
  transcriptEditor: {
    backgroundColor: '#FAFBFC',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(45,52,54,0.08)',
    overflow: 'hidden',
  },
  transcriptInput: {
    backgroundColor: 'transparent',
    fontSize: 15,
    lineHeight: 24,
    color: '#2D3436',
    maxHeight: 140,
    paddingHorizontal: 20,
    paddingTop: 0,
    paddingBottom: 0,
    paddingVertical: 14,
    minHeight: 124,
    fontWeight: '400',
    textAlignVertical: 'top',
  },
  transcriptInputExpanded: {
    maxHeight: 'none' as any, // Remove height constraint when expanded
    minHeight: 220,
    paddingVertical: 18,
  },
  diarySummarySection: {
    marginBottom: 18,
  },
  diarySummaryInput: {
    fontStyle: 'italic',
    minHeight: 90,
    maxHeight: 160,
  },
  // Integrated transcript controls
  transcriptControls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 20,
    backgroundColor: 'rgba(45,52,54,0.02)',
    borderTopWidth: 1,
    borderTopColor: 'rgba(45,52,54,0.06)',
    gap: 8,
  },
  transcriptControlButton: {
    paddingVertical: 2,
    paddingHorizontal: 4,
  },
  transcriptControlText: {
    fontSize: 12,
    color: '#636E72',
    fontWeight: '500',
  },
  controlDivider: {
    fontSize: 12,
    color: 'rgba(99,110,114,0.3)',
  },
  // AI Analysis - emphasized
  aiAnalysisSection: {
    marginBottom: 16,
  },
  aiAnalysisHeader: {
    marginBottom: 12,
  },
  aiAnalysisTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: '#2D3436',
    marginBottom: 4,
    letterSpacing: -0.2,
  },
  aiAnalysisSubtitle: {
    fontSize: 12,
    color: '#636E72',
    lineHeight: 16,
  },
  // Event cards - tightened spacing (10-15% reduction)
  eventCard: {
    marginBottom: 10,
    backgroundColor: '#FFF',
    borderRadius: 12,
    elevation: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.08,
    shadowRadius: 3,
  },
  eventCardContent: {
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  eventTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 6,
  },
  eventEmoji: {
    fontSize: 22,
    marginLeft: 4,
    marginRight: 10,
  },
  eventInfo: {
    flex: 1,
  },
  eventType: {
    fontSize: 15,
    fontWeight: '600',
    color: '#2D3436',
    letterSpacing: -0.2,
  },
  eventDescription: {
    fontSize: 13,
    lineHeight: 18,
    color: '#636E72',
    marginLeft: 46,
    marginBottom: 6,
  },
  impactRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginLeft: 46,
  },
  impactLabel: {
    fontSize: 11,
    color: '#B2BEC3',
    marginRight: 8,
    fontWeight: '500',
  },
  impactBadge: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    backgroundColor: '#F8FAFB',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(74,144,226,0.15)',
  },
  impactText: {
    fontSize: 12,
    color: '#4A90E2',
    fontWeight: '600',
  },
  // Simplified save options - no header
  saveOptionsSection: {
    marginBottom: 16,
  },
  diaryOption: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    paddingHorizontal: 4,
  },
  diaryOptionContent: {
    flex: 1,
    marginLeft: 8,
  },
  diaryOptionLabel: {
    fontSize: 14,
    color: '#2D3436',
    fontWeight: '500',
    marginBottom: 2,
  },
  diaryOptionHint: {
    fontSize: 11,
    color: '#B2BEC3',
    marginTop: 1,
  },
  diaryFormatOptions: {
    flexDirection: 'row',
    gap: 20,
    marginLeft: 46,
    marginTop: 6,
  },
  // Diary/Observation/Both classification row - separate from
  // diaryFormatOptions above because 3 longer labels at that style's
  // fixed 20px gap + 46px margin overflowed the modal width on-device.
  // flexWrap is kept as a safety net for very narrow screens, but gap/
  // margins were tightened (and "Both" shortened to a single ➕ emoji,
  // dropping the old dual 📔🌱 label) so all three options fit on one
  // line on a standard phone width in practice.
  classificationOptions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginLeft: 46,
    marginTop: 10,
    marginRight: 4,
  },
  radioOption: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  radioCircle: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#4A90E2',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 8,
  },
  radioCircleSelected: {
    borderColor: '#4A90E2',
  },
  radioDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#4A90E2',
  },
  radioLabel: {
    fontSize: 13,
    color: '#636E72',
    fontWeight: '500',
  },
  // Valence picker modal (preserved)
  valenceModalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  valenceModalContent: {
    backgroundColor: '#FFF',
    borderRadius: 12,
    width: '80%',
    maxWidth: 300,
    padding: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 10,
  },
  valenceModalTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#333',
    marginBottom: 16,
    textAlign: 'center',
  },
  valenceModalOption: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#EEE',
    backgroundColor: '#F8F8F8',
    borderRadius: 8,
    marginBottom: 8,
  },
  valenceModalOptionLast: {
    marginBottom: 16,
  },
  valenceModalOptionText: {
    fontSize: 16,
    color: '#333',
    textAlign: 'center',
    fontWeight: '500',
  },
  valenceModalCancel: {
    paddingVertical: 12,
    paddingHorizontal: 16,
    backgroundColor: '#FFF',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#DDD',
  },
  valenceModalCancelText: {
    fontSize: 16,
    color: '#666',
    textAlign: 'center',
  },
  error: {
    color: '#E74C3C',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 8,
    marginBottom: 12,
    paddingHorizontal: 8,
    lineHeight: 18,
  },
  // Action buttons - improved layout
  actionButtons: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 8,
    paddingTop: 8,
    paddingBottom: 24,
  },
  cancelButton: {
    flex: 1,
    borderColor: 'rgba(0,0,0,0.12)',
    borderWidth: 1.5,
  },
  saveButton: {
    flex: 2,
  },
});
