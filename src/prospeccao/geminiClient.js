let genAI = null;

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY || '';
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY não configurada no ambiente.');
  }
  if (!genAI) {
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    genAI = new GoogleGenerativeAI(apiKey);
  }
  return genAI;
}

function getModelName() {
  return process.env.GEMINI_MODEL || 'gemini-2.0-flash';
}

async function generateText({ systemInstruction, prompt, temperature = 0.7 }) {
  const client = getGeminiClient();
  const model = client.getGenerativeModel({
    model: getModelName(),
    ...(systemInstruction ? { systemInstruction } : {}),
  });

  const result = await model.generateContent({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature },
  });

  return result.response.text();
}

async function generateStructuredJson({ systemInstruction, prompt, responseSchema }) {
  const client = getGeminiClient();
  const model = client.getGenerativeModel({
    model: getModelName(),
    ...(systemInstruction ? { systemInstruction } : {}),
  });

  const result = await model.generateContent({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema,
    },
  });

  return JSON.parse(result.response.text());
}

module.exports = { generateText, generateStructuredJson };
