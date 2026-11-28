<template>
  <v-app>
    <!-- The main view stays alive while Settings is shown, so the objection ID, the options and a
         recording's progress are still there when you come back. -->
    <RouterView v-slot="{ Component }">
      <KeepAlive include="MainView">
        <component :is="Component" />
      </KeepAlive>
    </RouterView>
  </v-app>
</template>
