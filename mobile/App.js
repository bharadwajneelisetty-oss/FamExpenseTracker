import React from "react";
import { View, Text, ActivityIndicator } from "react-native";
import { useFonts } from "expo-font";
import { Ionicons } from "@expo/vector-icons";
import FinanceApp from "./FinanceAppGreen";

export default function App() {
    const [loaded, error] = useFonts({
        [Object.keys(Ionicons.font)[0]]:
            require("./assets/fonts/Ionicons.ttf")
    });

    if (!loaded) {
        return (
            <View style={{
                flex: 1,
                backgroundColor: "#0C1510",
                alignItems: "center",
                justifyContent: "center"
            }}>
                {error
                    ? <Text style={{color: "white"}}>Unable to load icons.</Text>
                    : <ActivityIndicator size="large" color="#2DD487" />
                }
            </View>
        );
    }

    return <FinanceApp nativeApi="https://famexpense-backend.vercel.app" />;
}
