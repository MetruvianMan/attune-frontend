import { Redirect, Tabs } from 'expo-router';
import { Text, View, ActivityIndicator, StyleSheet } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useAuthContext } from '../../contexts/AuthContext';

// Renders each tab's label with a capped font-scaling multiplier. With 7
// tabs sharing one screen width (Glossary moved into the Insights tab as
// a nested view - task 18), labels like "Insights"/"Rewards" already
// truncate to "Insigh..."/"Rewa..." even at the default system font size
// (visible on every device) - a larger iOS
// "Larger Text" accessibility setting shrinks the available room per
// label further, since the label itself grows to honor that. Capping (not
// removing) how much a tab label can grow keeps the accessibility setting
// meaningfully respected everywhere else in the app while keeping labels
// legible in a spot with a hard, fixed width limit and no room to expand
// into. maxFontSizeMultiplier caps growth rather than disabling scaling
// outright (tabBarAllowFontScaling: false would ignore the setting
// entirely here).
const renderTabLabel = (label: string) => ({ color, focused }: { color: string; focused: boolean }) => (
  <Text
    style={{ color, fontSize: 11, fontWeight: focused ? '700' : '400' }}
    maxFontSizeMultiplier={1.15}
    numberOfLines={1}
  >
    {label}
  </Text>
);

export default function TabsLayout() {
  const { isAuthenticated, isLoading } = useAuthContext();

  // Mirrors (auth)/_layout.tsx's complementary redirect (authenticated
  // -> tabs) - without this half, nothing ever routed an unauthenticated
  // session to /login at all. (tabs)/index.tsx maps to the app's root
  // path "/" (no top-level app/index.tsx exists), so with no guard
  // here, opening the app landed straight in the Today tab regardless
  // of session state - the login screen was only ever reached if
  // something explicitly navigated there. This is what testing the
  // Supabase Auth switch (RLS hardening task 3.4) surfaced: connecting
  // via the dev client with no session went straight into the tabs
  // with no login prompt at all. Not a regression from that switch -
  // this gap existed under the old custom-backend login too.
  if (isLoading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  if (!isAuthenticated) {
    return <Redirect href="/(auth)/login" />;
  }

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: '#2196F3',
        tabBarInactiveTintColor: '#999',
        headerShown: true,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Today',
          headerShown: false,
          tabBarLabel: renderTabLabel('Today'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="calendar-today" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="insights"
        options={{
          title: 'Insights',
          headerShown: false,
          tabBarLabel: renderTabLabel('Insights'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="chart-bar" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="conversation"
        options={{
          title: 'Chat',
          headerShown: false,
          tabBarLabel: renderTabLabel('Chat'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="message-text" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="rewards"
        options={{
          title: 'Rewards',
          headerShown: false,
          tabBarLabel: renderTabLabel('Rewards'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="gift" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="circle"
        options={{
          title: 'Circle',
          headerShown: false,
          tabBarLabel: renderTabLabel('Circle'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="account-group" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="documents"
        options={{
          title: 'Docs',
          headerShown: false,
          tabBarLabel: renderTabLabel('Docs'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="file-document" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: 'Profile',
          tabBarLabel: renderTabLabel('Profile'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="account-circle" size={size} color={color} />
          ),
        }}
      />
      {/* Hidden tabs */}
      <Tabs.Screen
        name="timeline"
        options={{
          href: null, // Hide from tab bar
        }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#fff',
  },
});
