import React from 'react';
import { View, StyleSheet, TouchableOpacity, Text as RNText, Animated } from 'react-native';
import { IconButton } from 'react-native-paper';
import { PaperText as Text } from './PaperText';
import { useRouter } from 'expo-router';
import DraggableFlatList, {
  ScaleDecorator,
  RenderItemParams,
} from 'react-native-draggable-flatlist';
import { Swipeable } from 'react-native-gesture-handler';
import { Event } from '../models';
import { colors, typography } from '../constants/theme';

interface DraggableEventListProps {
  events: Event[];
  onReorder: (events: Event[]) => void;
  onEdit: (eventId: string) => void;
  onEditDetails: (eventId: string) => void;
  onDelete: (eventId: string) => void;
  onEmojiTap?: (eventId: string) => void;
  formatEventType: (eventType: string) => string;
  getEventEmoji: (eventType: string) => string;
  onDragStateChange?: (isDragging: boolean) => void;
}

// Approximate height per event row. DraggableFlatList needs an
// explicit height here (scrollEnabled={false} - it relies entirely on
// the parent screen's own ScrollView), so this can't just auto-size.
// A single flat average across every row (the old approach) undersized
// the total height on any day where most events have notes, since a
// row WITH a notes line is meaningfully taller than one without -
// confirmed-reported bug: the LAST event in the list rendered below
// the bottom of this box and got visually clipped (its notes line
// wasn't visible at all). Computed per-row below instead, generous
// enough for a 2-line wrapped notes line (matching the notes
// RNText's numberOfLines={2} further down) - a little extra blank
// space at the bottom reads far better than real content being cut off.
const ROW_HEIGHT_NO_NOTES = 46;
const ROW_HEIGHT_WITH_NOTES = 82;

export function DraggableEventList({
  events,
  onReorder,
  onEdit,
  onEditDetails,
  onDelete,
  onEmojiTap,
  formatEventType,
  getEventEmoji,
  onDragStateChange,
}: DraggableEventListProps) {
  const router = useRouter();
  const [isDragging, setIsDragging] = React.useState(false);
  const swipeableRefs = React.useRef<Map<string, Swipeable>>(new Map());

  // Real measured height per event row (keyed by event id), captured
  // via onLayout on each row below. ROW_HEIGHT_NO_NOTES/
  // ROW_HEIGHT_WITH_NOTES are only an upper-bound ESTIMATE used before
  // a row has measured itself (first paint) - most notes only wrap to
  // 1 line, not the 2 lines the estimate budgets for, so relying on
  // the estimate alone once real measurements are available left a
  // visible gap of unused space below the last event on days where
  // every row measured shorter than its estimate (confirmed-reported:
  // 6 single-line-note events, each over-estimated, compounding into a
  // large visible gap). Measuring instead of guessing fixes both the
  // original clipping bug AND this excess-space regression at once -
  // the container always matches whatever actually rendered.
  const [measuredRowHeights, setMeasuredRowHeights] = React.useState<Record<string, number>>({});

  const handleRowLayout = React.useCallback((eventId: string, height: number) => {
    setMeasuredRowHeights((prev) => (prev[eventId] === height ? prev : { ...prev, [eventId]: height }));
  }, []);

  const containerHeight = events.reduce(
    (total, event) =>
      total + (measuredRowHeights[event.id] ?? (event.notes ? ROW_HEIGHT_WITH_NOTES : ROW_HEIGHT_NO_NOTES)),
    0
  );
  
  const handleDragBegin = () => {
    setIsDragging(true);
    onDragStateChange?.(true);
    // Close all open swipeables when dragging starts
    swipeableRefs.current.forEach((ref) => ref?.close());
  };
  
  const handleDragEnd = (data: Event[]) => {
    setIsDragging(false);
    onDragStateChange?.(false);
    onReorder(data);
  };
  
  const handleRelease = () => {
    setIsDragging(false);
    onDragStateChange?.(false);
  };

  const renderRightActions = (
    progress: Animated.AnimatedInterpolation<number>,
    dragX: Animated.AnimatedInterpolation<number>,
    item: Event
  ) => {
    // inputRange was -160 (two 80pt buttons: Edit + Delete) before Delete
    // was removed from this swipe menu. With only the single 80pt Edit
    // button left, the swipe never travels past ~-80px, so the old -160
    // range meant the icon/label never reached scale 1 (stuck around 0.5)
    // - the reported "smaller than before" sizing. Matches the single
    // remaining button's width now.
    const scale = dragX.interpolate({
      inputRange: [-80, 0],
      outputRange: [1, 0],
      extrapolate: 'clamp',
    });

    return (
      <View style={styles.swipeActionsContainer}>
        {/* Edit Event - full editor with all advanced controls. Delete
            was removed from this swipe menu - deleting is now handled by
            the always-visible trash icon in the row itself (see
            renderItem below), mirroring the Rewards tab's Daily Activity
            list, which has no swipe-to-delete either. */}
        <TouchableOpacity
          style={[styles.swipeActionButton, styles.swipeActionEdit]}
          onPress={() => {
            swipeableRefs.current.get(item.id)?.close();
            router.push(`/event-form?eventId=${item.id}`);
          }}
        >
          <Animated.View style={{ transform: [{ scale }], alignItems: 'center' }}>
            <Text style={styles.swipeActionIcon}>⚙️</Text>
            <Text style={styles.swipeActionLabel}>Edit Event</Text>
          </Animated.View>
        </TouchableOpacity>
      </View>
    );
  };
  
  const renderItem = ({ item, drag, isActive }: RenderItemParams<Event>) => {
    return (
      <ScaleDecorator>
        <Swipeable
          ref={(ref) => {
            if (ref) {
              swipeableRefs.current.set(item.id, ref);
            } else {
              swipeableRefs.current.delete(item.id);
            }
          }}
          renderRightActions={(progress, dragX) => renderRightActions(progress, dragX, item)}
          overshootRight={false}
          friction={2}
          rightThreshold={40}
          enabled={!isDragging}
        >
          <View
            style={[
              styles.eventRow,
              isActive && styles.eventRowActive,
            ]}
            onLayout={(e) => handleRowLayout(item.id, e.nativeEvent.layout.height)}
          >
            {/* Drag Handle - Only area that triggers drag */}
            <TouchableOpacity
              style={styles.dragHandle}
              onLongPress={drag}
              delayLongPress={250}
              activeOpacity={0.7}
            >
              <Text style={styles.dragIcon}>⠿</Text>
            </TouchableOpacity>

            {/* Event Info - Main content area, tappable to open full editor */}
            <TouchableOpacity 
              style={styles.eventInfo}
              onPress={() => router.push(`/event-form?eventId=${item.id}`)}
              activeOpacity={0.6}
            >
              <View style={styles.eventHeader}>
                {/* Tappable emoji for custom emoji picker */}
                {onEmojiTap ? (
                  <TouchableOpacity 
                    onPress={(e) => {
                      e.stopPropagation(); // Prevent parent tap from firing
                      onEmojiTap(item.id);
                    }}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <Text style={styles.eventEmoji}>
                      {item.customEmoji 
                        ? item.customEmoji 
                        : getEventEmoji(item.eventType)}
                    </Text>
                  </TouchableOpacity>
                ) : (
                  <Text style={styles.eventEmoji}>
                    {item.customEmoji 
                      ? item.customEmoji 
                      : getEventEmoji(item.eventType)}
                  </Text>
                )}
                
                {/* Event label - customLabel wins whenever it's set,
                    not only for eventType === 'custom'. This matches
                    the customLabel || getEventLabel(eventType) pattern
                    already used everywhere else (event-form.tsx,
                    EventsView.tsx, relationship-detail.tsx) - gating on
                    eventType === 'custom' here was a bug: it caused the
                    AI-generated specific title (persisted as customLabel
                    whenever it diverges from the canonical label - see
                    VoiceLogger.tsx's handleSave) to be silently ignored
                    for every normal (non-'custom') eventType, falling
                    back to the generic formatEventType(eventType) label
                    instead. */}
                <RNText style={styles.eventLabel} numberOfLines={1} ellipsizeMode="tail">
                  {item.customLabel 
                    ? item.customLabel 
                    : formatEventType(item.eventType)}
                </RNText>
                
                {/* Time - inline, left-aligned like before. flexShrink: 0
                    (see styles.eventTime) so a long title (e.g. an
                    AI-generated custom one like "Bedtime Struggles")
                    truncates with an ellipsis instead of pushing this
                    onto a wrapped second line - confirmed-reported bug,
                    the row's flexWrap previously let a too-wide title
                    force the time down rather than the title itself
                    just getting clipped. */}
                <Text style={styles.eventTime}>
                  {new Date(item.timestamp).toLocaleTimeString([], { 
                    hour: 'numeric', 
                    minute: '2-digit' 
                  })}
                </Text>
                
                {/* Severity indicator */}
                {item.severity && (
                  <Text style={styles.severity}>·{item.severity}/5</Text>
                )}
              </View>
              
              {/* Notes on second line if present. numberOfLines={2}
                  (was 1) - a single-line cap was ellipsizing notes that
                  weren't actually very long, just long enough to not
                  fit one narrow line at this font size - confirmed-
                  reported bug ("Used excellent manners at ice
                  cream..." truncating despite being a short note).
                  ROW_HEIGHT_WITH_NOTES above already budgets space for
                  a 2-line wrap. */}
              {item.notes && (
                <RNText style={styles.notes} numberOfLines={2} ellipsizeMode="tail">
                  {item.notes}
                </RNText>
              )}
            </TouchableOpacity>

            {/* Subtle pencil icon - always visible, quick note editing */}
            <TouchableOpacity 
              style={styles.quickNoteButton}
              onPress={(e) => {
                e.stopPropagation(); // Prevent swipeable from interfering
                onEdit(item.id);
              }}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            >
              <Text style={styles.quickNoteIcon}>✏️</Text>
            </TouchableOpacity>

            {/* Trash icon - instant delete, no confirmation, mirroring
                the Rewards tab's Daily Activity delete button exactly
                (same react-native-paper IconButton, same "delete-outline"
                icon, same size/color - see RewardsTabScreen.tsx's
                activityRight IconButton). onDelete here is expected to
                already do an optimistic removal + rollback-on-failure,
                not show its own confirmation dialog. Replaces the old
                swipe-left "Delete" action, which has been removed from
                renderRightActions above - this icon is now the only way
                to delete a row. */}
            <IconButton
              icon="delete-outline"
              size={16}
              color={colors.danger}
              onPress={(e) => {
                e.stopPropagation();
                onDelete(item.id);
              }}
              style={styles.deleteButton}
            />
          </View>
        </Swipeable>
      </ScaleDecorator>
    );
  };

  return (
    <View style={{ height: containerHeight }}>
      <DraggableFlatList
        data={events}
        onDragBegin={handleDragBegin}
        onDragEnd={({ data }) => handleDragEnd(data)}
        onRelease={handleRelease}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        containerStyle={styles.container}
        nestedScrollEnabled={true}
        scrollEnabled={false}
        activationDistance={15}
        dragItemOverflow={true}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  eventRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10, // Slightly increased for breathing room
    paddingHorizontal: 4,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.card,
    minHeight: 52, // Slightly taller for cleaner look
  },
  eventRowActive: {
    backgroundColor: '#F5F5F5',
    elevation: 4,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    zIndex: 10,
    borderRadius: 8,
  },
  dragHandle: {
    width: 40,
    height: 40,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 4,
    flexShrink: 0,
  },
  dragIcon: {
    fontSize: 20,
    color: colors.textMuted,
    opacity: 0.4,
  },
  eventInfo: {
    flex: 1,
    minWidth: 0,
    paddingRight: 8,
  },
  eventHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    marginBottom: 2,
  },
  eventEmoji: {
    fontSize: 18,
    marginRight: 6,
  },
  eventLabel: {
    fontSize: 15,
    fontWeight: '700', // Bolder - changed from '600'
    color: colors.text,
    lineHeight: 20,
    // Lets this shrink below its natural width instead of pushing
    // eventTime/severity onto a wrapped line when it's long (e.g. an
    // AI-generated custom title) - paired with numberOfLines={1} above,
    // a too-long label now ellipsizes in place rather than forcing the
    // row to wrap.
    flexShrink: 1,
  },
  eventTime: {
    fontSize: typography.caption.fontSize,
    color: colors.textMuted,
    marginLeft: 6,
    fontWeight: '500',
    flexShrink: 0,
  },
  severity: {
    fontSize: 11,
    color: colors.warm,
    marginLeft: 6,
    fontWeight: '500',
    flexShrink: 0,
  },
  notes: {
    fontSize: typography.caption.fontSize,
    color: colors.textDim,
    marginTop: 2,
    marginLeft: 0, // Align with emoji (no left margin)
    fontStyle: 'italic',
    lineHeight: 16,
  },
  // Quick note button - subtle but always visible
  quickNoteButton: {
    padding: 8,
    marginLeft: 4,
    justifyContent: 'center',
    alignItems: 'center',
  },
  quickNoteIcon: {
    fontSize: 16,
    opacity: 0.25, // Very subtle
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 0,
    flexShrink: 0,
    marginLeft: 8,
  },
  // Single menu button - minimal, subtle
  menuButton: {
    padding: 8,
    minWidth: 36,
    minHeight: 36,
    justifyContent: 'center',
    alignItems: 'center',
  },
  menuIcon: {
    fontSize: 22,
    opacity: 0.3, // Very subtle when not pressed
    fontWeight: '700',
    color: colors.textMuted,
  },
  // Keep old button styles for potential future use
  iconButton: {
    padding: 4,
    minWidth: 28,
    minHeight: 28,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pencilIcon: {
    fontSize: 16, // Larger (was smaller)
    opacity: 0.5,
  },
  dotsIcon: {
    fontSize: 18, // Larger
    opacity: 0.5,
    fontWeight: '700',
  },
  // Delete IconButton wrapper - matches RewardsTabScreen.tsx's
  // activityRight delete-outline IconButton exactly (same margin reset),
  // so the trash icon looks identical between the Today tab's Events
  // list and the Rewards tab's Daily Activity list.
  deleteButton: {
    margin: 0,
    marginLeft: 2,
  },
  // Swipe actions - iOS Mail style
  swipeActionsContainer: {
    flexDirection: 'row',
    alignItems: 'stretch',
    justifyContent: 'flex-end',
    height: '100%',
  },
  swipeActionButton: {
    width: 80,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 12,
  },
  swipeActionEdit: {
    backgroundColor: '#6B7280', // Gray for advanced editing
  },
  swipeActionIcon: {
    fontSize: 24,
    marginBottom: 4,
    textAlign: 'center',
  },
  swipeActionLabel: {
    fontSize: 11,
    color: '#FFFFFF',
    fontWeight: '600',
    textAlign: 'center',
  },
});
